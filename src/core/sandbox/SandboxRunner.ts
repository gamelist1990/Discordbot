/**
 * `runInSandbox` - the per-guild sandbox execution entry point.
 *
 * Runner selection is decided once per process (`detectSandboxRunner`) and
 * reported on every result. Hard limits (timeout, output cap, process-group
 * kill) are identical for both runners.
 *
 * Session lifecycle: this module exposes `createSession` / `closeSession`
 * (re-exported from SandboxWorkspace). The Staff AI task loop has no single
 * entry/exit point that could own a session without invasive changes, so
 * `runInSandbox` uses an implicit session: a session directory is created
 * around each call and removed afterwards, while `<guild>/home` persists
 * between calls. Callers that do have a session boundary can pass `sessionId`.
 */
import { spawn } from 'node:child_process';
import {
    buildBwrapArgv, buildPlainWrapperScript, buildSandboxEnv,
    detectSandboxRunner, plainProcessLimit, PLAIN_COMMAND_ENV,
} from './SandboxProfile.js';
import { clampTimeoutSec, OutputCollector, SANDBOX_MAX_COMMAND_BYTES } from './SandboxLimits.js';
import {
    buildGuildSandboxPaths, closeSession, createSession, defaultGuildVmRoot, ensureGuildSandboxDirs,
} from './SandboxWorkspace.js';
import { ensureEgressProxy, getEgressProxyUrl } from './EgressProxy.js';
import type { SandboxNetworkMode, SandboxRunOptions, SandboxRunResult } from './types.js';

interface SpawnPlan {
    runner: SandboxRunResult['runner'];
    file: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
}

function buildSpawnPlan(params: {
    sessionDir: string;
    guildHomeDir: string;
    network: SandboxNetworkMode;
    command: string;
    timeoutSec: number;
    proxyUrl?: string;
}): SpawnPlan {
    const env = buildSandboxEnv({
        sessionDir: params.sessionDir,
        guildHomeDir: params.guildHomeDir,
        proxyUrl: params.proxyUrl,
    });
    const detection = detectSandboxRunner();
    if (detection.runner === 'bwrap' && detection.bwrapPath) {
        return {
            runner: 'bwrap',
            file: detection.bwrapPath,
            // bwrap clears and rebuilds the environment itself.
            args: buildBwrapArgv({
                sessionDir: params.sessionDir,
                guildHomeDir: params.guildHomeDir,
                network: params.network,
                command: params.command,
                env,
            }),
            env: {},
            cwd: params.sessionDir,
        };
    }
    // Weaker fallback: no namespaces, only a scrubbed env and rlimits.
    return {
        runner: 'plain',
        file: '/bin/bash',
        args: ['--noprofile', '--norc', '-c', buildPlainWrapperScript(params.timeoutSec, plainProcessLimit())],
        env: { ...env, [PLAIN_COMMAND_ENV]: params.command },
        cwd: params.sessionDir,
    };
}

function executePlan(plan: SpawnPlan, timeoutSec: number): Promise<SandboxRunResult> {
    const stdout = new OutputCollector();
    const stderr = new OutputCollector();
    const startedAt = Date.now();

    return new Promise<SandboxRunResult>(resolve => {
        let settled = false;
        let timedOut = false;
        let timer: NodeJS.Timeout | undefined;
        const child = spawn(plan.file, plan.args, {
            cwd: plan.cwd,
            env: plan.env,
            // Own process group so a timeout kills the whole tree.
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const killTree = () => {
            if (!child.pid) return;
            try { process.kill(-child.pid, 'SIGKILL'); }
            catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
        };

        const finish = (exitCode: number | null) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({
                runner: plan.runner,
                exitCode,
                stdout: stdout.toString(),
                stderr: stderr.toString(),
                truncated: stdout.truncated || stderr.truncated,
                stdoutTruncated: stdout.truncated,
                stderrTruncated: stderr.truncated,
                timedOut,
                durationMs: Date.now() - startedAt,
            });
        };

        timer = setTimeout(() => {
            timedOut = true;
            killTree();
        }, timeoutSec * 1_000);

        child.stdout?.on('data', (data: Buffer) => stdout.push(data));
        child.stderr?.on('data', (data: Buffer) => stderr.push(data));
        child.on('error', (error: Error) => {
            stderr.push(`sandbox spawn failed: ${error.message}\n`);
            finish(null);
        });
        child.on('close', (code: number | null) => finish(code));
    });
}

/**
 * Runs `command` for `guildId` inside the sandbox.
 * Throws for invalid arguments (bad ids, empty/oversized command); process
 * failures are reported through the result instead.
 */
export async function runInSandbox(options: SandboxRunOptions): Promise<SandboxRunResult> {
    const guildId = typeof options.guildId === 'string' ? options.guildId.trim() : '';
    if (!guildId) throw new Error('guildId が指定されていません');
    const command = typeof options.command === 'string' ? options.command : '';
    if (!command.trim()) throw new Error('command が空です');
    if (Buffer.byteLength(command, 'utf8') > SANDBOX_MAX_COMMAND_BYTES) {
        throw new Error(`command が長すぎます（上限 ${SANDBOX_MAX_COMMAND_BYTES} バイト）`);
    }

    const timeoutSec = clampTimeoutSec(options.timeoutSec);
    const network: SandboxNetworkMode = options.network === 'proxy' ? 'proxy' : 'none';
    const rootDir = options.rootDir ?? defaultGuildVmRoot();
    const explicitSessionId = typeof options.sessionId === 'string' && options.sessionId.trim()
        ? options.sessionId.trim() : null;

    let sessionId: string;
    let paths: ReturnType<typeof buildGuildSandboxPaths>;
    if (explicitSessionId) {
        paths = buildGuildSandboxPaths(rootDir, guildId, explicitSessionId);
        await ensureGuildSandboxDirs(paths);
        sessionId = explicitSessionId;
    } else {
        const created = await createSession(guildId, { rootDir });
        paths = created;
        sessionId = created.sessionId;
    }

    try {
        // Proxy mode is cooperative (env vars only); `none` is kernel-enforced.
        let proxyUrl: string | undefined;
        if (network === 'proxy') {
            proxyUrl = getEgressProxyUrl() ?? (await ensureEgressProxy()).url;
        }
        const plan = buildSpawnPlan({
            sessionDir: paths.sessionDir,
            guildHomeDir: paths.homeDir,
            network,
            command,
            timeoutSec,
            proxyUrl,
        });
        return await executePlan(plan, timeoutSec);
    } finally {
        if (!explicitSessionId) {
            await closeSession(guildId, sessionId, { rootDir }).catch(() => undefined);
        }
    }
}

/** Human readable runner summary for startup logs (no secrets). */
export function describeSandboxRunner(): string {
    const detection = detectSandboxRunner();
    return detection.runner === 'bwrap'
        ? `bwrap (${detection.bwrapPath})`
        : `plain (bwrap 無し: ${detection.reason})`;
}

export { createSession, closeSession, buildGuildSandboxPaths };
export type { SandboxNetworkMode, SandboxRunOptions, SandboxRunResult } from './types.js';
