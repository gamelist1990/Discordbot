// src/commands/staff/subcommands/ai-tools/agent_md.ts
/**
 * Staff AI tool: read or append to the guild's Agent.md.
 * File layout and caps live in src/core/agents/AgentMarkdown.ts.
 */
import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import {
    AGENT_MD_FILE_CHAR_CAP, appendGuildAgentNote, readGuildAgentMd,
} from '../../../../core/agents/AgentMarkdown.js';
import { readDelegateGuildContext } from './delegate_task.js';

const MAX_NOTE_CHARS = 4_000;

export const agentMdDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'agent_md',
        description: 'このサーバーの運用メモ Agent.md を読む（read）か、日付付きノートを追記する（append_note）。readは現在の内容を返す。append_noteは## Notesへ追記し、初回はテンプレートを作成する。ファイル全体は16000文字までで、超える場合は古いノートから削除される。管理者による直接編集も可能。',
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['read', 'append_note'], description: 'read=現在の内容を取得、append_note=ノートを追記。' },
                note: { type: 'string', description: `append_noteで追記する内容（${MAX_NOTE_CHARS}文字以内）。` },
            },
            required: ['action'],
            additionalProperties: false,
        },
    },
};

export function parseAgentMdArgs(args: unknown): { action: 'read' | 'append_note'; note?: string } | { error: string } {
    const input = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    if (input.action !== 'read' && input.action !== 'append_note') {
        return { error: 'agent_md: action は read または append_note を指定してください。' };
    }
    if (input.action === 'read') return { action: 'read' };
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (!note) return { error: 'agent_md: append_note には note が必要です。' };
    if (note.length > MAX_NOTE_CHARS) {
        return { error: `agent_md: note は${MAX_NOTE_CHARS}文字以内にしてください。` };
    }
    return { action: 'append_note', note };
}

export const agentMdHandler: ToolHandler = async (args, context) => {
    const { guildId } = readDelegateGuildContext(context);
    if (!guildId) return { error: 'agent_md はサーバー内でのみ利用できます（ギルド情報がありません）。' };
    const parsed = parseAgentMdArgs(args);
    if ('error' in parsed) return parsed;

    try {
        if (parsed.action === 'read') {
            // The tool reports the current file, up to the same 16000-char file cap.
            const result = await readGuildAgentMd(guildId, { cap: AGENT_MD_FILE_CHAR_CAP });
            if (!result.exists) {
                return 'Agent.md はまだありません。append_note で作成できます（管理者がディスク上で直接作成することもできます）。';
            }
            return result.content.trim() ? result.content : '(Agent.md は空です)';
        }

        const result = await appendGuildAgentNote(guildId, parsed.note!);
        const notes: string[] = [`Agent.md に追記しました（現在 ${result.length} 文字）。`];
        if (result.droppedNotes > 0) {
            notes.push(`ファイル上限 ${AGENT_MD_FILE_CHAR_CAP} 文字を超えたため、古いノート ${result.droppedNotes} 件を削除しました。`);
        }
        if (result.hardTruncated) {
            notes.push(`上限を超えた末尾を切り詰めました。`);
        }
        return notes.join('\n');
    } catch (error) {
        return { error: `agent_md の実行に失敗しました: ${error instanceof Error ? error.message : String(error)}` };
    }
};
