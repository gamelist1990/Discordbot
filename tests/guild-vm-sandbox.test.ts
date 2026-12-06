import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    buildBwrapArgv, buildSandboxEnv, buildPlainWrapperScript,
    detectSandboxRunner, resetSandboxRunnerDetection, PLAIN_COMMAND_ENV,
    countUidProcesses, plainProcessLimit, PLAIN_PROCESS_LIMIT_MAX,
} from '../src/core/sandbox/SandboxProfile.ts';
import {
    OutputCollector, clampTimeoutSec, SANDBOX_DEFAULT_TIMEOUT_SEC, SANDBOX_MAX_TIMEOUT_SEC,
} from '../src/core/sandbox/SandboxLimits.ts';
import {
    buildGuildSandboxPaths, createSession, closeSession, pruneSessions, newSessionId,
} from '../src/core/sandbox/SandboxWorkspace.ts';
import { runInSandbox } from '../src/core/sandbox/SandboxRunner.ts';
import { isReadOnlyTool } from '../src/core/ai/ToolCallBatch.ts';

const SESSION = '/data/guild-vm/1/sessions/sess-1';
const HOME = '/data/guild-vm/1/home';

async function tempRoot(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), 'guild-vm-test-'));
}

// ---------------------------------------------------------------- bwrap argv

test('bwrap argv: network none unshares net and binds session/home read-write', () => {
    const env = buildSandboxEnv({ sessionDir: SESSION, guildHomeDir: HOME });
    const argv = buildBwrapArgv({
        sessionDir: SESSION, guildHomeDir: HOME, network: 'none',
        command: 'echo hi', env, exists: () => true,
    });
    assert.ok(argv.includes('--unshare-net'), 'none mode must unshare the network namespace');
    assert.ok(argv.includes('--unshare-pid'));
    assert.ok(argv.includes('--unshare-ipc'));
    assert.ok(argv.includes('--unshare-uts'));
    assert.ok(argv.includes('--die-with-parent'));
    const bindIndex = argv.indexOf('--bind');
    assert.deepEqual(argv.slice(bindIndex, bindIndex + 3), ['--bind', SESSION, SESSION]);
    assert.deepEqual(argv.slice(argv.indexOf('--bind', bindIndex + 1), argv.indexOf('--bind', bindIndex + 1) + 3),
        ['--bind', HOME, HOME]);
    assert.ok(argv.includes('--tmpfs') && argv.includes('--proc') && argv.includes('--dev'));
    assert.ok(argv.includes('--chdir') && argv[argv.indexOf('--chdir') + 1] === SESSION);
    assert.ok(argv.indexOf('--clearenv') < argv.indexOf('--setenv'), 'env must be cleared before setenv');
    assert.deepEqual(argv.slice(-4), ['--', '/bin/sh', '-lc', 'echo hi']);
    assert.ok(!argv.includes('http_proxy'), 'none mode must not receive proxy variables');
    assert.ok(!env.http_proxy);
});

test('bwrap argv: proxy mode keeps the net namespace and exports proxy env', () => {
    const env = buildSandboxEnv({ sessionDir: SESSION, guildHomeDir: HOME, proxyUrl: 'http://127.0.0.1:34567' });
    const argv = buildBwrapArgv({
        sessionDir: SESSION, guildHomeDir: HOME, network: 'proxy',
        command: 'curl -s https://api.pexserver.com', env, exists: () => true,
    });
    assert.ok(!argv.includes('--unshare-net'), 'proxy mode needs the host loopback to reach the proxy');
    for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) {
        const index = argv.indexOf(key);
        assert.ok(index >= 0, `${key} must be set`);
        assert.equal(argv[index + 1], 'http://127.0.0.1:34567');
    }
    assert.deepEqual(argv.slice(-4), ['--', '/bin/sh', '-lc', 'curl -s https://api.pexserver.com']);
});

test('bwrap argv: missing system paths are skipped, present ones read-only', () => {
    const argv = buildBwrapArgv({
        sessionDir: SESSION, guildHomeDir: HOME, network: 'none', command: 'true',
        env: {}, exists: p => p === '/usr' || p === '/bin',
    });
    const roBinds: string[] = [];
    argv.forEach((value, index) => { if (value === '--ro-bind') roBinds.push(argv[index + 1]); });
    assert.deepEqual(roBinds, ['/usr', '/bin']);
});

// ---------------------------------------------------------------- env / limits

test('sandbox env: minimal scrubbed set, no host leakage', () => {
    process.env.GUILD_VM_SHOULD_NOT_LEAK = '1';
    const env = buildSandboxEnv({ sessionDir: SESSION, guildHomeDir: HOME });
    assert.deepEqual(Object.keys(env).sort(),
        ['GUILD_HOME', 'HOME', 'LANG', 'LC_ALL', 'PATH', 'PWD', 'TMPDIR'].sort());
    assert.equal(env.HOME, SESSION);
    assert.equal(env.PWD, SESSION);
    assert.equal(env.GUILD_HOME, HOME);
    assert.ok(!('GUILD_VM_SHOULD_NOT_LEAK' in env));
    assert.ok(!env.PATH.includes('/home'), 'PATH must not include user home');
    const proxied = buildSandboxEnv({ sessionDir: SESSION, guildHomeDir: HOME, proxyUrl: 'http://127.0.0.1:1' });
    assert.equal(proxied.http_proxy, 'http://127.0.0.1:1');
    assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:1');
    delete process.env.GUILD_VM_SHOULD_NOT_LEAK;
});

test('timeout clamping: default 30, max 120, bad input falls back', () => {
    assert.equal(SANDBOX_DEFAULT_TIMEOUT_SEC, 30);
    assert.equal(SANDBOX_MAX_TIMEOUT_SEC, 120);
    assert.equal(clampTimeoutSec(undefined), 30);
    assert.equal(clampTimeoutSec(5), 5);
    assert.equal(clampTimeoutSec(0.2), 1);
    assert.equal(clampTimeoutSec(999), 120);
    assert.equal(clampTimeoutSec(0), 30);
    assert.equal(clampTimeoutSec(-3), 30);
    assert.equal(clampTimeoutSec(Number.NaN), 30);
    assert.equal(clampTimeoutSec(Number.POSITIVE_INFINITY), 30);
});

test('output capping: truncation flag is sticky and never exceeds the cap', () => {
    const collector = new OutputCollector(8);
    collector.push('abcdef');
    assert.equal(collector.truncated, false);
    collector.push('ghijkl');
    assert.equal(collector.truncated, true);
    assert.equal(collector.bytes, 8);
    assert.equal(collector.toString(), 'abcdefgh');
    collector.push('ignored');
    assert.equal(collector.toString(), 'abcdefgh');

    const exact = new OutputCollector(4);
    exact.push('abcd');
    assert.equal(exact.truncated, false);
    assert.equal(exact.toString(), 'abcd');

    const multibyte = new OutputCollector(10);
    multibyte.push(Buffer.from('ああああ', 'utf8')); // 12 bytes
    assert.equal(multibyte.truncated, true);
    assert.equal(multibyte.bytes, 10);
});

test('plain wrapper: rlimits and the command transported through env', () => {
    const script = buildPlainWrapperScript(30, 512);
    assert.match(script, /ulimit -t 30/);
    assert.match(script, /ulimit -f 131072/);
    assert.match(script, /ulimit -u 512/);
    assert.match(script, new RegExp('"' + '\\$' + PLAIN_COMMAND_ENV + '"'));
    const withoutProcessLimit = buildPlainWrapperScript(5, null);
    assert.doesNotMatch(withoutProcessLimit, /ulimit -u/);
    assert.match(withoutProcessLimit, /ulimit -t 5/);
});

test('plain process limit adapts to the uid thread count (RLIMIT_NPROC counts threads)', () => {
    assert.equal(plainProcessLimit(10), 256, 'floor keeps tiny counts sane');
    assert.equal(plainProcessLimit(4096), 4224);
    assert.equal(plainProcessLimit(PLAIN_PROCESS_LIMIT_MAX), null, 'a useless ceiling is skipped');
    assert.equal(plainProcessLimit(null), null);
    const counted = countUidProcesses();
    assert.ok(counted === null || counted > 0, 'the uid thread count should be a positive number');
});

// ---------------------------------------------------------------- workspace

test('workspace paths: guild home and session dirs are laid out per guild', () => {
    const paths = buildGuildSandboxPaths('/data/guild-vm', '123', 'sess-1');
    assert.equal(paths.guildRoot, path.join('/data', 'guild-vm', '123'));
    assert.equal(paths.homeDir, path.join('/data', 'guild-vm', '123', 'home'));
    assert.equal(paths.sessionDir, path.join('/data', 'guild-vm', '123', 'sessions', 'sess-1'));
    // The documented fixed relative location of the guild home.
    assert.equal(path.relative(paths.sessionDir, paths.homeDir), path.join('..', '..', 'home'));
});

test('workspace ids: traversal and separators are rejected', () => {
    assert.throws(() => buildGuildSandboxPaths('/data', '../evil', 's'), /guildId/);
    assert.throws(() => buildGuildSandboxPaths('/data', '123', 'a/b'), /sessionId/);
    assert.throws(() => buildGuildSandboxPaths('/data', '', 's'), /guildId/);
    assert.match(newSessionId(), /^[A-Za-z0-9_-]+$/);
});

test('session lifecycle: create, close removes only the session dir', async () => {
    const root = await tempRoot();
    try {
        const created = await createSession('guild-a', { rootDir: root });
        await fs.writeFile(path.join(created.sessionDir, 'scratch.txt'), 'temp');
        await fs.writeFile(path.join(created.homeDir, 'keep.txt'), 'persist');
        assert.ok(existsSync(created.sessionDir));
        assert.ok(existsSync(created.homeDir));

        assert.equal(await closeSession('guild-a', created.sessionId, { rootDir: root }), true);
        assert.ok(!existsSync(created.sessionDir));
        assert.ok(existsSync(path.join(created.homeDir, 'keep.txt')));
        assert.equal(await closeSession('guild-a', created.sessionId, { rootDir: root }), false);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('pruneSessions clears leftovers without touching home', async () => {
    const root = await tempRoot();
    try {
        const created = await createSession('guild-b', { rootDir: root });
        await fs.writeFile(path.join(created.sessionDir, 'x'), 'x');
        await fs.writeFile(path.join(created.homeDir, 'keep.txt'), 'persist');
        assert.equal(await pruneSessions('guild-b', { rootDir: root }), 1);
        assert.ok(!existsSync(created.sessionDir));
        assert.ok(existsSync(path.join(created.homeDir, 'keep.txt')));
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------- tool contract

test('sandbox_exec is a mutation barrier, never a parallel-safe read', () => {
    assert.equal(isReadOnlyTool('sandbox_exec', '{"command":"ls"}'), false);
    assert.equal(isReadOnlyTool('calculate_bash', '{"command":"echo $((1+1))"}'), true);
});

// ---------------------------------------------------------------- integration

const detection = detectSandboxRunner();
const canSpawn = detection.runner === 'bwrap' || existsSync('/bin/bash');

test('integration: echo runs, exits 0 and reports the runner', { skip: !canSpawn }, async () => {
    const root = await tempRoot();
    try {
        const result = await runInSandbox({
            guildId: 'guild-int', command: 'echo hello; pwd; echo "home=$GUILD_HOME"',
            timeoutSec: 20, rootDir: root,
        });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(result.timedOut, false);
        assert.equal(result.truncated, false);
        assert.ok(['bwrap', 'plain'].includes(result.runner));
        assert.match(result.stdout, /hello/);
        assert.match(result.stdout, new RegExp(`home=${path.join(root, 'guild-int', 'home')}`));
        assert.match(result.stdout, new RegExp(path.join(root, 'guild-int', 'sessions').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        // implicit per-call session was cleaned up
        const leftover = await fs.readdir(path.join(root, 'guild-int', 'sessions'));
        assert.deepEqual(leftover, []);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('integration: guild home persists between runs, session cwd does not', { skip: !canSpawn }, async () => {
    const root = await tempRoot();
    try {
        await runInSandbox({
            guildId: 'guild-persist', command: 'echo kept > "$GUILD_HOME/state.txt"',
            timeoutSec: 20, rootDir: root,
        });
        const second = await runInSandbox({
            guildId: 'guild-persist', command: 'cat "$GUILD_HOME/state.txt"; ls -A',
            timeoutSec: 20, rootDir: root,
        });
        assert.equal(second.exitCode, 0, second.stderr);
        assert.match(second.stdout, /kept/);
        assert.equal(second.stdout.split('\n').filter(line => line.trim() === 'state.txt').length, 0,
            'the session cwd must start empty (state.txt lives in the guild home)');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('integration: a sleeping command is timed out and killed', { skip: !canSpawn }, async () => {
    const root = await tempRoot();
    try {
        const started = Date.now();
        const result = await runInSandbox({
            guildId: 'guild-timeout', command: 'sleep 20', timeoutSec: 1, rootDir: root,
        });
        assert.equal(result.timedOut, true);
        assert.notEqual(result.exitCode, 0);
        assert.ok(Date.now() - started < 10_000, 'the process group must be killed promptly');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('integration: network none cannot open an outbound connection (bwrap only)', {
    skip: detection.runner !== 'bwrap',
}, async () => {
    const root = await tempRoot();
    try {
        const result = await runInSandbox({
            guildId: 'guild-net', timeoutSec: 20, rootDir: root,
            command: `getent ahosts example.com 2>/dev/null | head -1; bash -c 'echo > /dev/tcp/1.1.1.1/80' 2>/dev/null && echo NET_OPEN || echo NET_BLOCKED`,
        });
        assert.match(result.stdout, /NET_BLOCKED/);
        assert.ok(!/^example\.com/m.test(result.stdout), 'example.com must not resolve without a network');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('invalid commands are rejected before spawning', async () => {
    await assert.rejects(() => runInSandbox({ guildId: 'guild-x', command: '   ' }), /command が空/);
    await assert.rejects(() => runInSandbox({ guildId: '', command: 'true' }), /guildId/);
    await assert.rejects(() => runInSandbox({ guildId: '../x', command: 'true' }), /guildId/);
    await assert.rejects(() => runInSandbox({ guildId: 'guild-x', command: 'x'.repeat(16 * 1024 + 1) }), /長すぎ/);
});

test('runner detection is cached and overrideable', () => {
    resetSandboxRunnerDetection();
    const first = detectSandboxRunner();
    assert.ok(first.runner === 'bwrap' || first.runner === 'plain');
    assert.equal(detectSandboxRunner(), first);
    resetSandboxRunnerDetection();
});

test('catalog registers sandbox_exec; handler needs a guild and formats the result', { skip: !canSpawn }, async () => {    const { registerStaffAITools } = await import('../src/commands/staff/subcommands/ai-tools/catalog.ts');
    const { sandboxExecHandler } = await import('../src/commands/staff/subcommands/ai-tools/sandbox_exec.ts');
    const names: string[] = [];
    const handlers = new Map<string, (args: any, context?: any) => Promise<unknown>>();
    registerStaffAITools({
        registerTool: (definition: any, handler: any) => {
            names.push(definition.function.name);
            handlers.set(definition.function.name, handler);
        },
    } as any);
    assert.ok(names.includes('sandbox_exec'));

    const withoutGuild = await sandboxExecHandler({ command: 'echo hi' }, {}) as { error?: string };
    assert.match(String(withoutGuild.error), /サーバー内/);

    const root = await tempRoot();
    const previousRoot = process.env.GUILD_VM_ROOT;
    process.env.GUILD_VM_ROOT = root;
    try {
        const handler = handlers.get('sandbox_exec');
        assert.ok(handler);
        const output = await handler({ command: 'echo tool-ok; exit 3', timeout_sec: 30 }, { guildId: 'guild-tool' });
        assert.equal(typeof output, 'string');
        assert.match(output as string, /runner: (bwrap|plain)/);
        assert.match(output as string, /exit_code: 3/);
        assert.match(output as string, /timed_out: false/);
        assert.match(output as string, /tool-ok/);
    } finally {
        if (previousRoot === undefined) delete process.env.GUILD_VM_ROOT;
        else process.env.GUILD_VM_ROOT = previousRoot;
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('plain fallback: scrubbed env, isolated cwd, runner labelled honestly', {
    skip: !existsSync('/bin/bash'),
}, async () => {
    const root = await tempRoot();
    const previous = process.env.GUILD_VM_RUNNER;
    process.env.GUILD_VM_RUNNER = 'plain';
    resetSandboxRunnerDetection();
    try {
        const result = await runInSandbox({
            guildId: 'guild-plain', timeoutSec: 20, rootDir: root,
            command: 'echo plain-ok; echo "user=$USER"; echo "home=$HOME"; echo "pwd=$(pwd)"; echo "guild=$GUILD_HOME"',
        });
        assert.equal(result.runner, 'plain');
        assert.equal(result.exitCode, 0, result.stderr);
        assert.match(result.stdout, /plain-ok/);
        assert.match(result.stdout, /home=.*guild-plain.*sessions/);
        assert.match(result.stdout, /guild=.*guild-plain.*home/);
        assert.match(result.stdout, /user=\s*$/m, 'host USER must not leak into the sandbox');
        if (process.env.HOME) {
            assert.ok(!result.stdout.includes(`home=${process.env.HOME}`), 'host HOME must not leak');
        }
    } finally {
        if (previous === undefined) delete process.env.GUILD_VM_RUNNER;
        else process.env.GUILD_VM_RUNNER = previous;
        resetSandboxRunnerDetection();
        await fs.rm(root, { recursive: true, force: true });
    }
});
