/**
 * Isolation profiles for the per-guild sandbox.
 *
 * Primary runner: bubblewrap (`bwrap`). Read-only system directories, a
 * read-write session directory (cwd) and the persistent guild home, private
 * /tmp, private /proc and /dev, private pid/ipc/uts namespaces,
 * `--die-with-parent`, and a cleared environment rebuilt from a minimal set.
 *
 * Fallback runner (`plain`): a scrubbed-environment shell with rlimit guards.
 * It is NOT an isolation boundary - it only limits resource usage - and every
 * result it produces is labelled `runner: "plain"`.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import type { SandboxNetworkMode, SandboxRunnerName } from './types.js';

/** Fixed, minimal PATH inside both runners. */
export const SANDBOX_PATH = '/usr/local/bin:/usr/bin:/bin';
export const SANDBOX_LANG = 'C.UTF-8';

/** Read-only system trees required by ordinary CLI tools. Missing entries are skipped. */
const SYSTEM_RO_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32'];
/** Individual files: resolver/CA/NSS data needed for network-enabled modes. */
const SYSTEM_RO_FILES = [
    '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/group',
    '/etc/localtime', '/etc/ld.so.cache', '/etc/ssl', '/etc/ca-certificates', '/etc/pki',
    '/run/systemd/resolve',
];

export interface SandboxEnvOptions {
    /** cwd of the command; also HOME. */
    sessionDir: string;
    /** Persistent per-guild directory; exported as GUILD_HOME. */
    guildHomeDir: string;
    /** Set only in `proxy` network mode. */
    proxyUrl?: string;
}

/** The complete environment a sandboxed command sees. Nothing else is inherited. */
export function buildSandboxEnv(options: SandboxEnvOptions): Record<string, string> {
    const env: Record<string, string> = {
        PATH: SANDBOX_PATH,
        HOME: options.sessionDir,
        PWD: options.sessionDir,
        TMPDIR: '/tmp',
        LANG: SANDBOX_LANG,
        LC_ALL: SANDBOX_LANG,
        GUILD_HOME: options.guildHomeDir,
    };
    if (options.proxyUrl) {
        env.http_proxy = options.proxyUrl;
        env.https_proxy = options.proxyUrl;
        env.HTTP_PROXY = options.proxyUrl;
        env.HTTPS_PROXY = options.proxyUrl;
        env.ALL_PROXY = options.proxyUrl;
        env.NO_PROXY = 'localhost,127.0.0.1';
        env.no_proxy = env.NO_PROXY;
    }
    return env;
}

export interface BwrapArgvOptions {
    /** Absolute host path of the session directory (bound read-write, cwd). */
    sessionDir: string;
    /** Absolute host path of the guild home (bound read-write). */
    guildHomeDir: string;
    network: SandboxNetworkMode;
    command: string;
    env: Record<string, string>;
    /** Injectable filesystem probe so argv construction stays unit-testable. */
    exists?: (hostPath: string) => boolean;
}

/**
 * Builds the bwrap argv (excluding the executable itself).
 *
 * Proxy mode intentionally does NOT pass `--unshare-net`: a proxy bound to the
 * host's loopback is unreachable from a fresh network namespace, so proxy mode
 * is env-enforced (cooperative) while `none` is kernel-enforced.
 */
export function buildBwrapArgv(options: BwrapArgvOptions): string[] {
    const exists = options.exists ?? ((hostPath: string) => {
        try { fs.accessSync(hostPath); return true; } catch { return false; }
    });
    const argv: string[] = [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
    ];
    if (options.network === 'none') argv.push('--unshare-net');
    for (const dir of SYSTEM_RO_DIRS) {
        if (exists(dir)) argv.push('--ro-bind', dir, dir);
    }
    for (const file of SYSTEM_RO_FILES) {
        if (exists(file)) argv.push('--ro-bind', file, file);
    }
    // Private /tmp first: the rw binds below must be mounted on top of it, or a
    // workspace that happens to live under /tmp would be shadowed (and `--chdir`
    // would fail).
    argv.push('--tmpfs', '/tmp');
    argv.push('--proc', '/proc');
    argv.push('--dev', '/dev');
    // cwd (rw) and the persistent guild home (rw). `../../home` from cwd also
    // resolves because `..` is lexical and both paths are bound.
    argv.push('--bind', options.sessionDir, options.sessionDir);
    argv.push('--bind', options.guildHomeDir, options.guildHomeDir);
    argv.push('--hostname', 'guild-vm');
    argv.push('--chdir', options.sessionDir);
    argv.push('--clearenv');
    for (const [key, value] of Object.entries(options.env)) argv.push('--setenv', key, value);
    argv.push('--', '/bin/sh', '-lc', options.command);
    return argv;
}

/** File size rlimit for the plain runner: 64 MiB, in 512-byte blocks. */
export const PLAIN_ULIMIT_FILE_BLOCKS = 131_072;
/** Headroom above the uid's current process/thread count for the plain runner. */
export const PLAIN_PROCESS_HEADROOM = 128;
export const PLAIN_PROCESS_LIMIT_MIN = 256;
export const PLAIN_PROCESS_LIMIT_MAX = 16_384;
/** Env var used to hand the command to the plain wrapper without argv quoting games. */
export const PLAIN_COMMAND_ENV = 'GUILD_VM_COMMAND';

/**
 * Counts the real uid's processes *and threads* from /proc.
 *
 * RLIMIT_NPROC counts every thread of the uid, not just process groups, so a
 * fixed low limit (e.g. 256) makes `fork()` fail for ordinary commands such as
 * `$(pwd)` on any host where the bot user already runs more threads than that.
 * Best effort: returns null when /proc is unavailable.
 */
export function countUidProcesses(uid: number = typeof process.getuid === 'function' ? process.getuid() : -1): number | null {
    if (uid < 0) return null;
    let pids: string[];
    try {
        pids = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name));
    } catch {
        return null;
    }
    let total = 0;
    for (const pid of pids) {
        try {
            if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
            const threads = /^Threads:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
            total += threads ? Number(threads[1]) : 1;
        } catch { /* the process exited while we were counting */ }
    }
    return total;
}

/** Process rlimit for the plain runner: current usage + headroom, or null when useless. */
export function plainProcessLimit(current = countUidProcesses()): number | null {
    if (current === null) return null;
    const limit = current + PLAIN_PROCESS_HEADROOM;
    // Above the ceiling the limit no longer bounds anything meaningful.
    if (limit > PLAIN_PROCESS_LIMIT_MAX) return null;
    return Math.max(limit, PLAIN_PROCESS_LIMIT_MIN);
}

/**
 * Plain-runner wrapper. rlimits are best effort (`|| true`): a non-root process
 * may only lower them, and some shells/containers reject a few of them.
 */
export function buildPlainWrapperScript(timeoutSec: number, processLimit: number | null = null): string {
    const cpuSeconds = Math.max(1, Math.ceil(timeoutSec));
    const lines = [
        'set +e',
        `ulimit -t ${cpuSeconds} 2>/dev/null || true`,
        `ulimit -f ${PLAIN_ULIMIT_FILE_BLOCKS} 2>/dev/null || true`,
        'ulimit -c 0 2>/dev/null || true',
    ];
    if (processLimit !== null) lines.push(`ulimit -u ${processLimit} 2>/dev/null || true`);
    lines.push('umask 077');
    lines.push('exec /bin/bash --noprofile --norc -c "$' + PLAIN_COMMAND_ENV + '"');
    return lines.join('\n');
}

export interface SandboxRunnerDetection {
    runner: SandboxRunnerName;
    bwrapPath: string | null;
    /** Diagnostics for the report/logs; never contains secrets. */
    reason: string;
}

let cachedDetection: SandboxRunnerDetection | null = null;

/** Finds `bwrap` on PATH (or the usual absolute locations). */
export function findBwrapBinary(): string | null {
    const candidates: string[] = [];
    for (const dir of (process.env.PATH ?? SANDBOX_PATH).split(':')) {
        if (dir) candidates.push(path.join(dir, 'bwrap'));
    }
    candidates.push('/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap');
    for (const candidate of candidates) {
        try {
            if (!fs.statSync(candidate).isFile()) continue;
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch { /* keep looking */ }
    }
    return null;
}

/** Runs a trivial bwrap sandbox once; a modern bwrap with unprivileged user namespaces is required. */
function bwrapWorks(bwrapPath: string): boolean {
    const probe = spawnSync(bwrapPath, [
        '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
        '--unshare-pid', '--die-with-parent', '--clearenv', '--', '/bin/true',
    ], { timeout: 5_000, stdio: 'ignore' });
    return probe.status === 0;
}

/**
 * Detects the runner once and caches it for the process lifetime.
 * `GUILD_VM_RUNNER=plain` forces the fallback (or when bwrap cannot start).
 */
export function detectSandboxRunner(): SandboxRunnerDetection {
    if (cachedDetection) return cachedDetection;
    if ((process.env.GUILD_VM_RUNNER ?? '').trim().toLowerCase() === 'plain') {
        cachedDetection = { runner: 'plain', bwrapPath: null, reason: 'GUILD_VM_RUNNER=plain' };
        return cachedDetection;
    }
    const bwrapPath = findBwrapBinary();
    if (!bwrapPath) {
        cachedDetection = { runner: 'plain', bwrapPath: null, reason: 'bwrap が見つかりません' };
        return cachedDetection;
    }
    if (!bwrapWorks(bwrapPath)) {
        cachedDetection = { runner: 'plain', bwrapPath, reason: 'bwrap は存在しますが名前空間を作成できません' };
        return cachedDetection;
    }
    cachedDetection = { runner: 'bwrap', bwrapPath, reason: `bwrap: ${bwrapPath}` };
    return cachedDetection;
}

/** Test-only: drop the cached detection so env changes take effect. */
export function resetSandboxRunnerDetection(): void {
    cachedDetection = null;
}
