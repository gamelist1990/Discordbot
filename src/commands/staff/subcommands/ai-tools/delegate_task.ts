// src/commands/staff/subcommands/ai-tools/delegate_task.ts
/**
 * Staff AI tool: delegate a self-contained subtask to a one-level subagent.
 *
 * The runtime (limits, profiles, concurrency) lives in src/core/agents.
 * This file only validates the model-facing args and maps the result to a
 * tool string / tool error.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import type { OpenAIChatManager } from '../../../../core/ai/OpenAIChatManager.js';
import {
    isSubagentProfile, spawnSubagent, type SubagentProfileName, type SubagentResult,
} from '../../../../core/agents/SubagentRunner.js';

const MAX_TASK_CHARS = 4_000;
const MAX_BRIEF_CONTEXT_CHARS = 4_000;

export const delegateTaskDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'delegate_task',
        description: '自己完結したサブタスク（調査、複数手順の検証、サンドボックス作業）をサブエージェントへ委任し、その要約だけを受け取る。サブエージェントは一階層のみで、さらに委任はできない。互いに独立したサブタスクは、1回の応答で複数のdelegate_task呼び出しを並列に出してよい（各呼び出しは独立、sandboxセッションは呼び出しごと）。依頼文には、目的・調べる対象・完了条件・必要な文脈を自己完結で書く。',
        parameters: {
            type: 'object',
            properties: {
                task: { type: 'string', description: `委任する自己完結したタスク。${MAX_TASK_CHARS}文字以内。` },
                profile: {
                    type: 'string',
                    enum: ['research', 'sandbox'],
                    description: 'research（既定）はWeb検索・ページ取得・漫画/アニメ検索・チャンネル履歴検索。sandboxはそれにsandbox_execを加える。',
                },
                context: { type: 'string', description: `サブエージェントへ渡す補足コンテキスト（任意、${MAX_BRIEF_CONTEXT_CHARS}文字以内）。` },
            },
            required: ['task'],
            additionalProperties: false,
        },
    },
};

export interface ParsedDelegateTaskArgs {
    task: string;
    profile: SubagentProfileName;
    context?: string;
}

/** Pure validation; returns an error string for the model instead of throwing. */
export function parseDelegateTaskArgs(args: unknown): ParsedDelegateTaskArgs | { error: string } {
    const input = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    if (!task) return { error: 'DELEGATE_ERROR: task に委任する作業を指定してください。' };
    if (task.length > MAX_TASK_CHARS) {
        return { error: `DELEGATE_ERROR: task は${MAX_TASK_CHARS}文字以内にしてください。タスクを分割してください。` };
    }
    const profile = input.profile === undefined ? 'research' : input.profile;
    if (!isSubagentProfile(profile)) {
        return { error: 'DELEGATE_ERROR: profile は research または sandbox を指定してください。' };
    }
    const context = typeof input.context === 'string' ? input.context.trim() : '';
    if (context.length > MAX_BRIEF_CONTEXT_CHARS) {
        return { error: `DELEGATE_ERROR: context は${MAX_BRIEF_CONTEXT_CHARS}文字以内にしてください。` };
    }
    return { task, profile, ...(context ? { context } : {}) };
}

export function readDelegateGuildContext(context: unknown): { guildId: string | null; channelId: string | null } {
    const value = (context ?? {}) as Record<string, any>;
    const guildId = value.guildId ?? value.guild?.id;
    const channelId = value.channelId ?? value.channel?.id;
    return {
        guildId: typeof guildId === 'string' && guildId.trim() ? guildId.trim() : null,
        channelId: typeof channelId === 'string' && channelId.trim() ? channelId.trim() : null,
    };
}

/**
 * Build the handler with an injectable spawn function so tests can exercise the
 * validation/default-profile contract without a model call.
 */
export function createDelegateTaskHandler(
    spawn: (options: Parameters<typeof spawnSubagent>[0]) => Promise<SubagentResult> = spawnSubagent,
): ToolHandler {
    return async (args, context) => {
        const parsed = parseDelegateTaskArgs(args);
        if ('error' in parsed) return parsed;
        const { guildId, channelId } = readDelegateGuildContext(context);
        if (parsed.profile === 'sandbox' && !guildId) {
            return { error: 'DELEGATE_ERROR: sandbox プロファイルはサーバー内でのみ利用できます（ギルド情報がありません）。' };
        }
        const result = await spawn({
            task: parsed.task,
            profile: parsed.profile,
            context: parsed.context,
            guildId,
            channelId,
            toolContext: context,
        }).catch((error: unknown) => ({
            summary: '',
            toolCallCount: 0,
            error: `DELEGATE_ERROR: サブエージェントの起動に失敗しました: ${
                error instanceof Error ? error.message : String(error)}`,
        }));
        if (result.error) return { error: result.error };
        return result.summary;
    };
}

export const delegateTaskHandler = createDelegateTaskHandler();

/**
 * Ambient dot has no interaction object, so its guild is carried through
 * AsyncLocalStorage instead of a shared mutable field (concurrent guilds).
 * The same ALS guild is handed to the subagent's tool context, which is what
 * sandbox_exec resolves the per-guild sandbox from.
 */
export const dotDelegateScope = new AsyncLocalStorage<{ guildId: string; channelId?: string }>();

/**
 * Dot may delegate with either profile (research or sandbox); research stays
 * the default when the model omits it. Validation and the sandbox guild
 * requirement are shared with the Staff AI handler.
 */
export function registerDotDelegateTaskTool(
    manager: Pick<OpenAIChatManager, 'registerTool'>,
    handler: ToolHandler = delegateTaskHandler,
): void {
    manager.registerTool(delegateTaskDefinition, async (args) => {
        const scope = dotDelegateScope.getStore();
        if (!scope?.guildId) {
            return { error: 'DELEGATE_ERROR: この文脈ではサーバー情報がなく委任できません。' };
        }
        const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
        return handler({
            ...input,
            profile: input.profile === undefined ? 'research' : input.profile,
        }, {
            guildId: scope.guildId,
            channelId: scope.channelId,
            guild: { id: scope.guildId },
        });
    });
}
