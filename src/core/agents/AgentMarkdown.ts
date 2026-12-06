/**
 * Per-guild Agent.md ("server operating note").
 *
 *   <dataDir>/guild-agents/<guildId>/Agent.md
 *
 * `<dataDir>` follows the bot's existing Database convention (`<cwd>/Database`),
 * next to `guild-vm`, so the files live with the rest of the persisted state.
 * Admins may edit the file directly on disk; the bot only appends dated notes.
 */
import fs from 'fs/promises';
import path from 'path';
import { database } from '../persistence/Database.js';

export const GUILD_AGENTS_DIR_NAME = 'guild-agents';
export const AGENT_MD_FILENAME = 'Agent.md';
/** Cap for the content injected into an agent prompt. */
export const AGENT_MD_PROMPT_CHAR_CAP = 4_000;
/** Hard cap for the whole file written by this module / reported by the tool. */
export const AGENT_MD_FILE_CHAR_CAP = 16_000;
export const AGENT_MD_TRUNCATION_MARKER =
    '\n\n[Agent.md は文字数上限のため切り詰めました]';

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const AGENT_MD_TEMPLATE = [
    '# Agent.md — サーバー運用メモ',
    '',
    'このファイルはスタッフAIとサブエージェントが参照するサーバー固有の運用メモです。',
    '管理者はディスク上で直接編集できます（1ファイル16000文字まで）。',
    '',
    '## Notes',
    '',
].join('\n');

export interface AgentMdOptions {
    /** Override for tests/ops. Defaults to `<dataDir>/guild-agents`. */
    rootDir?: string;
    cap?: number;
}

export interface AgentMdReadResult {
    exists: boolean;
    /** Content after applying the requested cap (marker appended when truncated). */
    content: string;
    truncated: boolean;
    /** Full file content as read (no prompt cap). */
    raw: string;
}

export interface AgentMdAppendResult {
    content: string;
    droppedNotes: number;
    hardTruncated: boolean;
}

export function defaultGuildAgentsRoot(): string {
    return path.join(database.getDataDir(), GUILD_AGENTS_DIR_NAME);
}

export function assertSafeGuildId(guildId: string): string {
    const id = typeof guildId === 'string' ? guildId.trim() : '';
    if (!SAFE_ID.test(id)) throw new Error('guildId が不正です（英数字・-・_ の64文字以内）');
    return id;
}

export function guildAgentMdPath(guildId: string, rootDir = defaultGuildAgentsRoot()): string {
    return path.join(path.resolve(rootDir), assertSafeGuildId(guildId), AGENT_MD_FILENAME);
}

/** Truncate to `cap` characters including a visible marker. */
export function truncateAgentMd(content: string, cap = AGENT_MD_PROMPT_CHAR_CAP): { content: string; truncated: boolean } {
    if (content.length <= cap) return { content, truncated: false };
    const keep = Math.max(0, cap - AGENT_MD_TRUNCATION_MARKER.length);
    return { content: content.slice(0, keep) + AGENT_MD_TRUNCATION_MARKER, truncated: true };
}

export async function readGuildAgentMd(
    guildId: string,
    options: AgentMdOptions = {},
): Promise<AgentMdReadResult> {
    const file = guildAgentMdPath(guildId, options.rootDir);
    try {
        const raw = await fs.readFile(file, 'utf8');
        const capped = truncateAgentMd(raw, options.cap ?? AGENT_MD_PROMPT_CHAR_CAP);
        return { exists: true, content: capped.content, truncated: capped.truncated, raw };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') return { exists: false, content: '', truncated: false, raw: '' };
        throw error;
    }
}

/** Prompt-facing loader: null when the file is absent or unreadable. */
export async function loadGuildAgentMd(
    guildId: string,
    options: AgentMdOptions = {},
): Promise<string | null> {
    try {
        const result = await readGuildAgentMd(guildId, options);
        return result.exists && result.content.trim() ? result.content : null;
    } catch {
        return null;
    }
}

function jstDate(now: number): string {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date(now));
}

function oneLine(text: string): string {
    return text.replace(/\s*\r?\n\s*/g, ' / ').replace(/\s+/g, ' ').trim();
}

/**
 * Append a dated bullet under `## Notes`, dropping the oldest notes first when
 * the file would exceed `cap`. The rest of the document is preserved.
 */
export function appendNoteToAgentDocument(
    document: string,
    note: string,
    now = Date.now(),
    cap = AGENT_MD_FILE_CHAR_CAP,
): AgentMdAppendResult {
    const bullet = `- ${jstDate(now)}: ${oneLine(note)}`;
    let text = document && document.trim() ? document.replace(/\r\n/g, '\n') : AGENT_MD_TEMPLATE;
    if (!text.endsWith('\n')) text += '\n';

    const heading = '## Notes';
    let headingIndex = text.indexOf(heading);
    if (headingIndex < 0) {
        text += `\n${heading}\n`;
        headingIndex = text.indexOf(heading);
    }
    const sectionStart = headingIndex + heading.length;
    const nextHeading = text.indexOf('\n## ', sectionStart);
    const sectionEnd = nextHeading < 0 ? text.length : nextHeading;
    const before = text.slice(0, sectionStart).replace(/\s*$/, '\n');
    const after = nextHeading < 0 ? '' : text.slice(nextHeading);
    let section = text.slice(sectionStart, sectionEnd);

    const sectionLines = section.split('\n');
    const notes = sectionLines.filter(line => line.trimStart().startsWith('- '));
    // Keep admin-written prose inside ## Notes; only bullet notes are disposable.
    const otherLines = sectionLines.filter(line => !line.trimStart().startsWith('- ')).join('\n').trim();
    notes.push(bullet);
    let droppedNotes = 0;

    const render = (): string => {
        const body = notes.length > 0 ? notes.join('\n') + '\n' : '';
        return `${before}${otherLines ? otherLines + '\n' : ''}${body}${after}`;
    };

    let rendered = render();
    while (rendered.length > cap && notes.length > 0) {
        notes.shift();
        droppedNotes += 1;
        rendered = render();
    }

    let hardTruncated = false;
    if (rendered.length > cap) {
        rendered = rendered.slice(0, cap);
        hardTruncated = true;
    }
    return { content: rendered, droppedNotes, hardTruncated };
}

export async function appendGuildAgentNote(
    guildId: string,
    note: string,
    options: AgentMdOptions & { now?: number } = {},
): Promise<AgentMdAppendResult & { length: number }> {
    const file = guildAgentMdPath(guildId, options.rootDir);
    const trimmed = typeof note === 'string' ? note.trim() : '';
    if (!trimmed) throw new Error('note が空です');
    let existing: string | null = null;
    try {
        existing = await fs.readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    const result = appendNoteToAgentDocument(
        existing ?? AGENT_MD_TEMPLATE,
        trimmed,
        options.now ?? Date.now(),
        options.cap ?? AGENT_MD_FILE_CHAR_CAP,
    );
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, result.content, { encoding: 'utf8', mode: 0o600 });
    return { ...result, length: result.content.length };
}
