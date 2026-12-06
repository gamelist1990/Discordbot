/** Per-guild sandbox ("small VM") shared types. */

/**
 * Network policy for a sandboxed command.
 *
 * - `none`   : kernel-enforced. bubblewrap adds `--unshare-net`; the command
 *              gets only a loopback-less new network namespace.
 * - `proxy`  : cooperative. The host network namespace is kept (a localhost
 *              proxy is unreachable from a fresh net namespace) and only the
 *              `http_proxy` / `https_proxy` environment variables are set, so
 *              well-behaved clients go through the allowlist proxy. A command
 *              that ignores proxy variables can still reach the internet.
 */
export type SandboxNetworkMode = 'none' | 'proxy';

/** Which isolation implementation actually ran. Reported honestly in results. */
export type SandboxRunnerName = 'bwrap' | 'plain';

export interface SandboxRunOptions {
    /** Discord guild id; selects the persistent workspace. */
    guildId: string;
    /** Shell command line, executed with `/bin/sh -lc <command>` semantics. */
    command: string;
    /** Default `none`. */
    network?: SandboxNetworkMode;
    /** Clamped to [1, 120]; defaults to 30. */
    timeoutSec?: number;
    /**
     * Reuse an existing session directory (see `createSession`). When omitted a
     * throw-away session directory is created for this single run and removed
     * afterwards; the guild home persists either way.
     */
    sessionId?: string;
    /** Override for the workspace root (tests). Defaults to `<cwd>/Database/guild-vm`. */
    rootDir?: string;
}

export interface SandboxRunResult {
    runner: SandboxRunnerName;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    /** True when any stream exceeded the 64 KiB cap and was cut. */
    truncated: boolean;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
    timedOut: boolean;
    durationMs: number;
}
