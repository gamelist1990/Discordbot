/**
 * Per-guild sandbox workspace layout.
 *
 *   <dataDir>/guild-vm/<guildId>/home                     persistent, survives runs
 *   <dataDir>/guild-vm/<guildId>/sessions/<sessionId>/    ephemeral cwd of one run
 *
 * `<dataDir>` follows the bot's existing Database convention (`<cwd>/Database`),
 * so the sandbox lives next to the other persisted state.
 */
import fs from 'fs/promises';
import path from 'path';
import { randomBytes } from 'crypto';

export const GUILD_VM_DIR_NAME = 'guild-vm';

/** Discord snowflakes and our generated session ids are `[A-Za-z0-9_-]`. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface GuildSandboxPaths {
    guildRoot: string;
    /** Persistent per-guild home (also exported as GUILD_HOME). */
    homeDir: string;
    sessionsDir: string;
    /** cwd of the command; equals `../home`'s sibling session dir. */
    sessionDir: string;
}

export function defaultGuildVmRoot(): string {
    const override = process.env.GUILD_VM_ROOT?.trim();
    if (override) return path.resolve(override);
    return path.join(process.cwd(), 'Database', GUILD_VM_DIR_NAME);
}

export function assertSafeSandboxId(value: string, label: string): string {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!SAFE_ID.test(id)) throw new Error(`${label} が不正です（英数字・-・_ の64文字以内）`);
    return id;
}

export function buildGuildSandboxPaths(rootDir: string, guildId: string, sessionId: string): GuildSandboxPaths {
    const safeGuild = assertSafeSandboxId(guildId, 'guildId');
    const safeSession = assertSafeSandboxId(sessionId, 'sessionId');
    const guildRoot = path.join(path.resolve(rootDir), safeGuild);
    const homeDir = path.join(guildRoot, 'home');
    const sessionsDir = path.join(guildRoot, 'sessions');
    return { guildRoot, homeDir, sessionsDir, sessionDir: path.join(sessionsDir, safeSession) };
}

/** Short, filesystem-safe, collision-resistant session id. */
export function newSessionId(now = Date.now()): string {
    return `${now.toString(36)}-${randomBytes(4).toString('hex')}`;
}

export async function ensureGuildSandboxDirs(paths: GuildSandboxPaths): Promise<void> {
    await Promise.all([
        fs.mkdir(paths.homeDir, { recursive: true, mode: 0o700 }),
        fs.mkdir(paths.sessionsDir, { recursive: true, mode: 0o700 }),
        fs.mkdir(paths.sessionDir, { recursive: true, mode: 0o700 }),
    ]);
}

/**
 * Creates a session directory (and the guild home if missing).
 * Call `closeSession` when the session ends.
 */
export async function createSession(guildId: string, options: { rootDir?: string; sessionId?: string } = {}): Promise<GuildSandboxPaths & { sessionId: string }> {
    const rootDir = options.rootDir ?? defaultGuildVmRoot();
    const sessionId = assertSafeSandboxId(options.sessionId ?? newSessionId(), 'sessionId');
    const paths = buildGuildSandboxPaths(rootDir, guildId, sessionId);
    await ensureGuildSandboxDirs(paths);
    return { ...paths, sessionId };
}

/**
 * Removes the session directory; the guild home (and anything the command left
 * there) is preserved. Returns false when the directory did not exist.
 */
export async function closeSession(guildId: string, sessionId: string, options: { rootDir?: string } = {}): Promise<boolean> {
    const rootDir = options.rootDir ?? defaultGuildVmRoot();
    const paths = buildGuildSandboxPaths(rootDir, guildId, sessionId);
    try {
        await fs.access(paths.sessionDir);
    } catch {
        return false;
    }
    await fs.rm(paths.sessionDir, { recursive: true, force: true });
    return true;
}

/** Removes every leftover session of a guild (startup hygiene). Never touches `home`. */
export async function pruneSessions(guildId: string, options: { rootDir?: string } = {}): Promise<number> {
    const rootDir = options.rootDir ?? defaultGuildVmRoot();
    const safeGuild = assertSafeSandboxId(guildId, 'guildId');
    const sessionsDir = path.join(path.resolve(rootDir), safeGuild, 'sessions');
    let entries: string[];
    try {
        entries = await fs.readdir(sessionsDir);
    } catch {
        return 0;
    }
    let removed = 0;
    for (const entry of entries) {
        if (!SAFE_ID.test(entry)) continue;
        await fs.rm(path.join(sessionsDir, entry), { recursive: true, force: true });
        removed++;
    }
    return removed;
}
