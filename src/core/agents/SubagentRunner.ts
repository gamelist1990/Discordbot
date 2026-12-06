/**
 * One-level subagent runtime.
 *
 * A subagent is a fresh OpenAIChatManager with its own conversation and a tool
 * profile that is an explicit allowlist of existing tool definitions. It never
 * receives `delegate_task`, so delegation cannot recurse beyond one level.
 *
 * Limits: 8 tool rounds by default (hard cap 16), 180 s wall clock, and at most
 * 3 concurrent subagents process-wide. Failures are returned as structured
 * error strings; nothing is thrown through the calling agent's turn.
 */
import { OpenAIChatManager, type GenerateTextOptions } from '../ai/OpenAIChatManager.js';
import type { ResponseApiStreamDelta, ToolExecutionStep } from '../ai/ChatGPTClient.js';
import type { OpenAIChatCompletionMessage, OpenAITool, ToolHandler } from '../../types/openai.js';
import { config } from '../../config.js';
import { buildGuildAgentContextSections } from './AgentContext.js';
import { webSearchDefinition, webSearchHandler } from '../ChatAIChannel/tools/webSearchBing.js';
import { fetchPublicUrlDefinition, fetchPublicUrlHandler } from '../../commands/staff/subcommands/ai-tools/fetchPublicUrl.js';
import { searchMangaDefinition, searchMangaHandler } from '../../commands/staff/subcommands/ai-tools/mangaSearch.js';
import { searchAnimeDefinition, searchAnimeHandler } from '../../commands/staff/subcommands/ai-tools/animeSearch.js';
import { searchChannelMessagesDefinition, searchChannelMessagesHandler } from '../../commands/staff/subcommands/ai-tools/channelSearch.js';
import { collectHistoryDefinition, collectHistoryHandler } from '../../commands/staff/subcommands/ai-tools/history.js';
import { sandboxExecDefinition, sandboxExecHandler } from '../../commands/staff/subcommands/ai-tools/sandbox_exec.js';

export type SubagentProfileName = 'research' | 'sandbox';

export const SUBAGENT_DEFAULT_TOOL_TURNS = 8;
export const SUBAGENT_MAX_TOOL_TURNS = 16;
export const SUBAGENT_DEFAULT_TIMEOUT_MS = 180_000;
export const SUBAGENT_MAX_TIMEOUT_MS = 600_000;
export const SUBAGENT_MAX_CONCURRENCY = 3;
/** Model-facing cap for the returned summary. */
export const SUBAGENT_SUMMARY_CHAR_CAP = 8_000;
const SUMMARY_TRUNCATION_MARKER = '\n[サブエージェント要約は文字数上限で切り詰めました]';

interface SubagentToolEntry {
    definition: OpenAITool;
    handler: ToolHandler;
}

/**
 * Reuse the catalog's existing definitions/handlers. Every name here is also a
 * real Staff AI tool; no tool is implemented twice for subagents.
 */
const SUBAGENT_TOOL_REGISTRY: Record<string, SubagentToolEntry> = {
    web_search: { definition: webSearchDefinition, handler: webSearchHandler },
    fetch_url: { definition: fetchPublicUrlDefinition, handler: fetchPublicUrlHandler },
    search_manga: { definition: searchMangaDefinition, handler: searchMangaHandler },
    search_anime: { definition: searchAnimeDefinition, handler: searchAnimeHandler },
    search_channel_messages: { definition: searchChannelMessagesDefinition, handler: searchChannelMessagesHandler },
    collect_channel_history: { definition: collectHistoryDefinition, handler: collectHistoryHandler },
    sandbox_exec: { definition: sandboxExecDefinition, handler: sandboxExecHandler },
};

const RESEARCH_TOOLS = [
    'web_search', 'fetch_url', 'search_manga', 'search_anime',
    'search_channel_messages', 'collect_channel_history',
] as const;

export const SUBAGENT_PROFILES: Record<SubagentProfileName, readonly string[]> = {
    research: RESEARCH_TOOLS,
    sandbox: [...RESEARCH_TOOLS, 'sandbox_exec'],
};

export function isSubagentProfile(value: unknown): value is SubagentProfileName {
    return value === 'research' || value === 'sandbox';
}

export function resolveProfileTools(profile: SubagentProfileName): SubagentToolEntry[] {
    return SUBAGENT_PROFILES[profile].map(name => {
        const entry = SUBAGENT_TOOL_REGISTRY[name];
        if (!entry) throw new Error(`Unknown subagent tool: ${name}`);
        return entry;
    });
}

/** Minimal manager surface so tests can substitute a fake. */
export interface SubagentManagerLike {
    registerTool(definition: OpenAITool, handler: ToolHandler): void;
    setToolContext(context: unknown): void;
    streamResponseText(
        messages: OpenAIChatCompletionMessage[],
        onDelta: (delta: ResponseApiStreamDelta) => void,
        options?: GenerateTextOptions,
    ): Promise<void>;
}

export interface SpawnSubagentOptions {
    task: string;
    guildId?: string | null;
    channelId?: string | null;
    profile?: SubagentProfileName;
    /** Free-form brief for the subagent (not tool context). */
    context?: string;
    /** Passed to tool handlers; use the real interaction in production. */
    toolContext?: unknown;
    maxToolTurns?: number;
    timeoutMs?: number;
}

export interface SubagentUsage {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    generatedSeconds?: number;
}

export interface SubagentResult {
    summary: string;
    toolCallCount: number;
    usage?: SubagentUsage;
    /** Present instead of a summary when the run failed. */
    error?: string;
}

export interface SubagentRuntimeDeps {
    createManager?: () => SubagentManagerLike;
    /** Defaults to Agent.md + the skills catalog for the guild. */
    loadAgentSections?: (guildId?: string | null) => Promise<string>;
}

let activeSubagents = 0;

export function activeSubagentCount(): number {
    return activeSubagents;
}

/** Test helper: clear the process-wide concurrency counter. */
export function resetSubagentRuntimeForTests(): void {
    activeSubagents = 0;
}

export function clampToolTurns(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return SUBAGENT_DEFAULT_TOOL_TURNS;
    return Math.max(1, Math.min(SUBAGENT_MAX_TOOL_TURNS, Math.trunc(n)));
}

export function clampTimeoutMs(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return SUBAGENT_DEFAULT_TIMEOUT_MS;
    return Math.max(1, Math.min(SUBAGENT_MAX_TIMEOUT_MS, Math.trunc(n)));
}

export function buildSubagentSystemPrompt(args: {
    task: string;
    profile: SubagentProfileName;
    context?: string;
    agentSections?: string;
}): string {
    const tools = SUBAGENT_PROFILES[args.profile].join(', ');
    return [
        'あなたは親エージェントから委任されたサブエージェントです。与えられたタスクだけを、提供されたツールで完結させてください。',
        '最後に、結論・確認できた事実・出典URL・未確認点だけを簡潔にまとめた要約を返してください。中間の思考や長い作業ログは返さないでください。',
        `- 利用できるツール: ${tools}`,
        '- さらに別のサブエージェントへ委任することはできません（delegate_task は提供されていません）。',
        '- ツール結果に無いことを断定しない。失敗・取得できなかった点は失敗として要約する。',
        '- 日本語で、簡潔に。',
        '',
        '## タスク',
        args.task.trim(),
        ...(args.context?.trim() ? ['', '## 委任元からの補足コンテキスト', args.context.trim()] : []),
        ...(args.agentSections?.trim() ? ['', args.agentSections.trim()] : []),
    ].join('\n');
}

function clampSummary(text: string): string {
    if (text.length <= SUBAGENT_SUMMARY_CHAR_CAP) return text;
    return text.slice(0, SUBAGENT_SUMMARY_CHAR_CAP - SUMMARY_TRUNCATION_MARKER.length) + SUMMARY_TRUNCATION_MARKER;
}

function failure(error: string, toolCallCount = 0): SubagentResult {
    return { summary: '', toolCallCount, error };
}

/**
 * Spawn a fresh subagent and return only its final summary.
 * Never throws: timeouts, model errors, busy limits and validation all become
 * a `SUBAGENT_*` error string for the calling tool handler.
 */
export async function spawnSubagent(
    options: SpawnSubagentOptions,
    deps: SubagentRuntimeDeps = {},
): Promise<SubagentResult> {
    const task = typeof options?.task === 'string' ? options.task.trim() : '';
    if (!task) return failure('SUBAGENT_ERROR: task が空です。委任する作業を具体的に指定してください。');
    const profile = options.profile ?? 'research';
    if (!isSubagentProfile(profile)) {
        return failure('SUBAGENT_ERROR: profile は research または sandbox を指定してください。');
    }
    if (activeSubagents >= SUBAGENT_MAX_CONCURRENCY) {
        return failure(
            `SUBAGENT_BUSY: サブエージェントは同時${SUBAGENT_MAX_CONCURRENCY}件までです。`
            + '少し待ってから再試行するか、タスクを減らしてください（再試行可能）。',
        );
    }

    activeSubagents += 1;
    const maxToolTurns = clampToolTurns(options.maxToolTurns);
    const timeoutMs = clampTimeoutMs(options.timeoutMs);
    const guildId = typeof options.guildId === 'string' ? options.guildId.trim() : '';
    const channelId = typeof options.channelId === 'string' ? options.channelId.trim() : '';
    let toolCallCount = 0;
    const seenCallIds = new Set<string>();
    let usage: SubagentUsage | undefined;
    let summary = '';

    const controller = new AbortController();
    let rejectTimeout!: (error: Error) => void;
    const timeoutPromise = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
    // Avoid an unhandled rejection if the deadline fires before the race attaches.
    timeoutPromise.catch(() => { /* handled by Promise.race below */ });
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        let agentSections = '';
        try {
            agentSections = deps.loadAgentSections
                ? await deps.loadAgentSections(guildId || null)
                : await buildGuildAgentContextSections({ guildId: guildId || null });
        } catch { /* context is optional; never fail the subagent for it */ }

        const createManager = deps.createManager ?? (() => new OpenAIChatManager());
        const manager = createManager();
        for (const entry of resolveProfileTools(profile)) {
            manager.registerTool(entry.definition, entry.handler);
        }
        manager.setToolContext(options.toolContext ?? {
            guildId: guildId || undefined,
            guild: guildId ? { id: guildId } : undefined,
            channelId: channelId || undefined,
        });

        // Wall-clock budget covers the model/tool run; local context loading is
        // bounded by small file reads and is not part of the 180 s model budget.
        timer = setTimeout(() => {
            controller.abort(new Error('subagent timeout'));
            rejectTimeout(new Error('subagent timeout'));
        }, timeoutMs);

        const systemPrompt = buildSubagentSystemPrompt({ task, profile, context: options.context, agentSections });
        const messages: OpenAIChatCompletionMessage[] = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: '与えられたタスクを実行し、要約だけを返してください。' },
        ];

        const run = manager.streamResponseText(messages, (delta) => {
            if (delta.type === 'usage') {
                usage = {
                    ...(delta.inputTokens !== undefined ? { inputTokens: delta.inputTokens } : {}),
                    ...(delta.outputTokens !== undefined ? { outputTokens: delta.outputTokens } : {}),
                    ...(delta.totalTokens !== undefined ? { totalTokens: delta.totalTokens } : {}),
                    ...(delta.generatedSeconds !== undefined ? { generatedSeconds: delta.generatedSeconds } : {}),
                };
                return;
            }
            if (delta.type !== 'text') return;
            summary += delta.text;
        }, {
            model: config.pexAi.model,
            strictModel: true,
            maxTokens: 2_048,
            maxToolRounds: maxToolTurns,
            maxRateLimitRounds: 0,
            suppressToolTurnText: true,
            requestLabel: 'subagent',
            signal: controller.signal,
            usageContext: { guildId: guildId || undefined, purpose: 'subagent' },
            statusContext: {
                kind: 'subagent',
                guildId: guildId || null,
                channelId: channelId || null,
                model: config.pexAi.model,
            },
            onToolStep: (step: ToolExecutionStep) => {
                if (step.phase !== 'started') return;
                if (step.callId) {
                    if (seenCallIds.has(step.callId)) return;
                    seenCallIds.add(step.callId);
                }
                toolCallCount += 1;
            },
        });

        // Race so a manager that ignores AbortSignal cannot hold the caller past the deadline.
        await Promise.race([run, timeoutPromise]);

        if (controller.signal.aborted) {
            return failure(
                `SUBAGENT_TIMEOUT: サブエージェントが${Math.round(timeoutMs / 1000)}秒以内に完了しませんでした。`
                + 'タスクを分割するか、もう一度試してください（再試行可能）。',
                toolCallCount,
            );
        }
        const finalText = summary.trim();
        if (!finalText) {
            return failure('SUBAGENT_EMPTY: サブエージェントは要約を返しませんでした。もう一度試してください。', toolCallCount);
        }
        return { summary: clampSummary(finalText), toolCallCount, ...(usage ? { usage } : {}) };
    } catch (error) {
        if (controller.signal.aborted) {
            return failure(
                `SUBAGENT_TIMEOUT: サブエージェントが${Math.round(timeoutMs / 1000)}秒以内に完了しませんでした。`
                + 'タスクを分割するか、もう一度試してください（再試行可能）。',
                toolCallCount,
            );
        }
        const message = error instanceof Error ? error.message : String(error);
        return failure(`SUBAGENT_ERROR: サブエージェントの実行に失敗しました: ${message.slice(0, 600)}`, toolCallCount);
    } finally {
        if (timer) clearTimeout(timer);
        activeSubagents = Math.max(0, activeSubagents - 1);
    }
}
