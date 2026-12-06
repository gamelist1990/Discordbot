/**
 * Per-guild sandbox ("small VM") public surface.
 *
 *   SandboxRunner   runInSandbox / runner detection
 *   SandboxProfile  bwrap argv, env, plain wrapper, bwrap detection
 *   SandboxWorkspace  <dataDir>/guild-vm layout + session create/close
 *   SandboxLimits   timeout clamping + output cap collector
 *   EgressProxy     allowlist HTTP/CONNECT proxy + pure host matcher
 */
export {
    runInSandbox, describeSandboxRunner, createSession, closeSession,
} from './SandboxRunner.js';
export type { SandboxNetworkMode, SandboxRunOptions, SandboxRunResult, SandboxRunnerName } from './types.js';
export {
    SANDBOX_DEFAULT_TIMEOUT_SEC, SANDBOX_MAX_TIMEOUT_SEC, SANDBOX_OUTPUT_CAP_BYTES,
    SANDBOX_MAX_COMMAND_BYTES, clampTimeoutSec, OutputCollector,
} from './SandboxLimits.js';
export {
    SANDBOX_PATH, buildBwrapArgv, buildSandboxEnv, buildPlainWrapperScript,
    detectSandboxRunner, findBwrapBinary, resetSandboxRunnerDetection,
} from './SandboxProfile.js';
export {
    GUILD_VM_DIR_NAME, buildGuildSandboxPaths, defaultGuildVmRoot,
    ensureGuildSandboxDirs, newSessionId, pruneSessions,
} from './SandboxWorkspace.js';
export type { GuildSandboxPaths } from './SandboxWorkspace.js';
export {
    SANDBOX_ALLOWED_HOSTS, isHostAllowed, normalizeHost, startEgressProxy,
    ensureEgressProxy, getEgressProxyUrl, stopEgressProxy,
} from './EgressProxy.js';
export type { EgressProxyHandle, EgressProxyOptions } from './EgressProxy.js';
