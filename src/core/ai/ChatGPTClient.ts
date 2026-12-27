import { DiscordAnswer, DiscordAnswerError, DISCORD_ANSWER_INSTRUCTION } from './DiscordAnswer.js';
import { responseModel, ResponseModelError, type ResponseModel } from './ResponseModel.js';
// src/core/ai/ChatGPTClient.ts
import { staffGemmaPrefixProof, type StaffGemmaPrefixScope } from './StaffGemmaPrefixScope.js';
import { extractTextFormToolCall } from './TextFormToolCall.js';
import OpenAI from 'openai';
import { toolResultError, toolStepArguments } from './ToolResultStatus.js';
import { executeToolBatch } from './ToolCallBatch.js';
import { toolResultSummary } from './ToolResultSummary.js';
import { ToolProtocolTextFilter, stripToolProtocolText } from './ToolProtocolTextFilter.js';
import { ThinkingStreamDemux } from './ThinkingStreamDemux.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AIProgressGuard, AIProgressStalledError, AI_LOOP_STOP_MESSAGE, AI_LOOP_FINALIZE_INSTRUCTION } from './AIProgressGuard.js';
import { config } from '../../config.js';
import { ChatGPTModel } from './ChatGPTModels.js';
import { Logger } from '../../utils/Logger.js';
import { normalizeProxyError } from './normalizeProxyError.js';
import { runAIRequestWithPriority, type AIRequestPriority } from './AIBackgroundWork.js';
import { recordAIUsage } from './AIUsageMetrics.js';
import {
    OpenAIChatCompletionChunk,
    OpenAIChatCompletionMessage,
    OpenAIChatCompletionRequest,
    OpenAIChatCompletionResponse,
    OpenAITool,
    OpenAIToolCall,
    ToolHandler,
} from '../../types/openai.js';

export type PrefillLayer = { index: number; count: number };
export type PrefillProgress = { done: number; total: number; layer?: PrefillLayer };

export type PrefillTiming = { tokens?: number; elapsedMs?: number; tokensPerSecond?: number };

/** Explicit backend prompt timing only; do not use usage, estimated size, or decode timing. */
export function prefillTimingOf(value: unknown): PrefillTiming | null {
    if (typeof value !== 'object' || value === null) return null;
    const timing = value as Record<string, unknown>;
    const number = (value: unknown, min: number) =>
        typeof value === 'number' && Number.isFinite(value) && value >= min ? value : undefined;
    const reportedTokens = number(timing.prompt_n, 0);
    const tokens = reportedTokens !== undefined && Number.isSafeInteger(reportedTokens) ? reportedTokens : undefined;
    const ms = number(timing.prompt_ms, 0);
    const elapsedMs = ms !== undefined && ms > 0 ? ms : undefined;
    const direct = number(timing.prompt_per_second, 0);
    const ratio = tokens !== undefined && tokens > 0 && elapsedMs !== undefined ? tokens / (elapsedMs / 1000) : undefined;
    const tokensPerSecond = direct && direct > 0 ? direct : ratio && Number.isFinite(ratio) ? ratio : undefined;
    if (elapsedMs === undefined && tokensPerSecond === undefined) return null;
    return { tokens, elapsedMs, tokensPerSecond };
}

// Only initial pure-text turns can share a prefix with a prior Discord turn.
function isScopedNativeTextInput(input: unknown): boolean {
    if (typeof input === 'string') return true;
    if (!Array.isArray(input)) return false;
    return input.every(item => !!item && typeof item === 'object' &&
        (item.type === undefined || item.type === 'message') &&
        (typeof item.content === 'string' || (Array.isArray(item.content) &&
            item.content.every((part: any) => part?.type === 'input_text' || part?.type === 'output_text'))));
}

export interface ChatOptions {
    model?: ModelSelectionInput;
    strictModel?: boolean;
    /** Route-specific, explicitly configured equivalents of the requested model ID. */
    modelAliases?: Readonly<Record<string, readonly string[]>>;
    onResponseModel?: (model: ResponseModel) => void;
    /** Commit a Discord answer only after a completed, unambiguous final round. */
    discordAnswer?: true | { searchEvidence: string };
    statefulResponses?: boolean;
    responseJsonFormat?: boolean;
    fallbackOnLimitOnly?: boolean;
    level?: 0 | 1 | 2 | 3;
    reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    /** llama.cpp 等のサーバーへそのまま渡す chat template 引数（例: { enable_thinking: false }）。 */
    chatTemplateKwargs?: Record<string, unknown>;
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    stream?: boolean;
    includeUsage?: boolean;
    apiEndpoint?: string;
    apiEndpoints?: string[];
    apiKey?: string;
    requestLabel?: string;
    onRateLimitWait?: (info: RateLimitWaitInfo) => void | Promise<void>;
    onToolStep?: (step: ToolExecutionStep) => void | Promise<void>;
    onToolCallDelta?: (call: ToolCallStreamDelta) => void;
    /** 各モデル呼び出しの送信直前に呼ばれる。表示用の prefill 進捗推定に使う。 */
    onPrefillStart?: (info: { round: number; estimatedPromptTokens: number }) => void;
    /** 実 prefill 進捗（Strata の strata.prefill チャンク／Responses の response.prefill_progress イベント）。対応バックエンドでのみ呼ばれる。 */
    onPrefillProgress?: (info: PrefillProgress & { round: number }) => void;
    /** Backend-reported or directly derived prompt timing, when the backend exposes it. */
    onPrefillTiming?: (info: PrefillTiming & { round: number }) => void;
    /** Force a short ordered tool sequence once per tool round, then return to automatic selection. */
    forceToolSequence?: string[];
    /** Return a verified final answer when the caller knows this tool batch completed its task. */
    completeAfterTools?: (results: Array<{ name: string; output: string }>) => string | undefined;
    /** Hold each turn's text until complete; tool-turn prose is narration. */
    suppressToolTurnText?: boolean;
    /** Require native function calls on effectful Responses API turns. */
    nativeToolsOnly?: boolean;
    /** Do not commit text or tool calls for a truncated/unterminated Responses stream. */
    requireCompletedResponse?: boolean;
    /** Shared between initial, tool continuation, and the caller's one recovery. */
    requestBudget?: ModelRequestBudget;
    maxToolRounds?: number;
    responseContextTokens?: number;
    responseTextAccepted?: (text: string) => boolean;
    maxRateLimitRounds?: number;
    disableTools?: boolean;
    allowedToolNames?: readonly string[];
    staffGemmaPrefixScope?: StaffGemmaPrefixScope;
    onBufferedAnswer?: (round: number) => void;
    signal?: AbortSignal;
    priority?: AIRequestPriority;
    /**
     * 利用統計（AIUsageMetrics）用の文脈。共通層がレスポンス単位で記録する。
     * guildId が無い呼び出しは全体統計にだけ入る。
     */
    usageContext?: { guildId?: string | null; purpose?: string };
}

export class AIRequestBudgetError extends Error {}
class ResponseStreamFailedError extends Error {
    constructor() { super('Model response failed'); }
}
export class ModelRequestBudget {
    private count = 0;
    constructor(private readonly limit: number) {}
    get used(): number { return this.count; }
    take(): void {
        if (this.count >= this.limit) throw new AIRequestBudgetError('AI request limit reached');
        this.count++;
    }
}

export interface ToolExecutionStep {
    phase: 'started' | 'completed' | 'failed';
    name: string;
    round: number;
    callId?: string;
    arguments?: string;
    error?: string;
    resultSummary?: string;
}

export interface ToolCallStreamDelta {
    name: string;
    round: number;
    callId?: string;
    itemId?: string;
    index?: number;
    arguments?: string;
    argumentCharacters: number;
    argumentsComplete: boolean;
}

export interface ChatGPTClientOptions {
    apiKey?: string;
    apiEndpoint?: string;
    defaultModel?: string;
    proxyEndpoints?: string[];
    rateLimitMaxWaitMs?: number;
    suppressContentDiagnostics?: boolean;
}

export interface AvailableModel {
    id: string;
    count: number;
    created: number;
    ownedBy: string;
}

interface ModelCacheEntry {
    models: AvailableModel[];
    fetchedAt: number;
}

interface ToolCallBufferItem {
    id?: string;
    name?: string;
    arguments: string;
}

type ClientAuth = {
    apiEndpoint: string;
    apiKey: string;
};

export type ModelSelection = ChatGPTModel | string;
export type ModelSelectionInput = ModelSelection | ModelSelection[];

export interface RateLimitWaitInfo {
    requestLabel: string;
    apiEndpoint: string;
    model: string | null;
    waitMs: number;
    retryAt: string;
    status: number | null;
    requestId: string | null;
}

export type ResponseApiStreamDelta = {
    type: 'text' | 'thinking';
    text: string;
} | {
    type: 'usage';
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    predictedTokens?: number;
    predictedPerSecond?: number;
    cachedInputTokens?: number;
    /** timings.predicted_ms 由来の生成時間（秒、prefill を含まない）。 */
    generatedSeconds?: number;
};

interface ModelRoute {
    auth: ClientAuth;
    model: string;
}

interface ResponseTurn {
    answer?: DiscordAnswer;
    route?: ModelRoute;
    calls: Set<string>;
}

function isFinalResponseMessage(item: {type?: unknown; phase?: unknown; role?: unknown} | undefined): boolean {
    return item?.type === 'message' && (item.role === undefined || item.role === 'assistant')
        && (item.phase === undefined || item.phase === null || item.phase === 'final_answer');
}

interface ResponseFunctionCallItem {
    id?: string;
    outputIndex?: number;
    callId: string;
    name: string;
    arguments: string;
    complete?: boolean;
}

/** Chat Completions レスポンスから利用統計を取り出す（実測: cached は prompt_tokens_details、生成時間は timings.predicted_ms）。 */
export function chatUsageOf(response: {
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null } | null;
    timings?: { predicted_ms?: number; predicted_n?: number; predicted_per_second?: number } | null;
}): { inputTokens?: number; outputTokens?: number; cachedTokens?: number | null; generatedSeconds?: number } {
    const usage = response.usage ?? undefined;
    const timings = response.timings ?? undefined;
    const generatedSeconds = typeof timings?.predicted_ms === 'number' && timings.predicted_ms > 0
        ? timings.predicted_ms / 1000
        : typeof timings?.predicted_n === 'number' && typeof timings?.predicted_per_second === 'number' && timings.predicted_per_second > 0
            ? timings.predicted_n / timings.predicted_per_second
            : undefined;
    return {
        inputTokens: usage?.prompt_tokens,
        outputTokens: usage?.completion_tokens,
        cachedTokens: typeof usage?.prompt_tokens_details?.cached_tokens === 'number'
            ? usage.prompt_tokens_details.cached_tokens : null,
        generatedSeconds,
    };
}

/** 表示専用: リクエストペイロードの文字数からプロンプト量を粗く推定する（日本語・JSON主体の実測比 0.45 トークン/文字）。 */
export function estimatePromptTokensFromPayload(payload: unknown): number {
    try {
        const p = payload as { messages?: unknown; input?: unknown; instructions?: unknown } | null;
        if (!p || typeof p !== 'object') return 0;
        let chars = 0;
        for (const value of [p.messages, p.input, p.instructions]) {
            if (value === undefined || value === null) continue;
            chars += typeof value === 'string' ? value.length : JSON.stringify(value)?.length ?? 0;
        }
        return Math.max(0, Math.round(chars * 0.45));
    } catch { return 0; }
}

/** Approximate context usage including tool schemas; binary media is counted separately. */
function responseContextSize(value: unknown): number {
    let media = 0;
    const json = JSON.stringify(value, (key, entry) => {
        if ((key === 'image_url' || key === 'video_url') && typeof entry === 'string') {
            media += key === 'video_url' ? 8192 : 2048;
            return '';
        }
        return entry;
    }) ?? '';
    let tokens = media;
    for (const ch of json) tokens += ch.codePointAt(0)! < 128 ? 0.4 : 1;
    return Math.ceil(tokens);
}

function fitResponseContext(input: any[], tools: OpenAITool[], window: number, requested: number) {
    const overhead = responseContextSize(tools) + 2048;
    const target = window - overhead - Math.min(requested, 8192);
    let fitted = input;
    if (responseContextSize(fitted) > target) {
        // Keep the original messages, function call IDs/arguments and the most recent results.
        // Only evict old model reasoning and shorten old tool output when there is real pressure.
        let latestCall = -1;
        for (let i = fitted.length - 1; i >= 0; i--) {
            if (fitted[i]?.type === 'function_call') { latestCall = i; break; }
        }
        if (latestCall >= 0) {
            fitted = fitted.filter((item, i) => i >= latestCall || item?.type !== 'reasoning');
            for (const limit of [12000, 4000, 1200]) {
                if (responseContextSize(fitted) <= target) break;
                const latestOutput = fitted.findLastIndex(item => item?.type === 'function_call_output');
                fitted = fitted.map((item, i) => {
                    if (i >= latestOutput || item?.type !== 'function_call_output' ||
                        typeof item.output !== 'string' || item.output.length <= limit) return item;
                    return { ...item, output: item.output.slice(0, Math.floor(limit * 0.75))
                        + '\n[古いツール結果をコンテキスト管理のため短縮]\n' + item.output.slice(-Math.floor(limit * 0.25)) };
                });
            }
        }
    }
    const available = window - overhead - responseContextSize(fitted);
    if (available < 1024) throw new AIRequestBudgetError('Response context window exhausted');
    return { input: fitted, maxTokens: Math.min(requested, available) };
}

export class ChatGPTClient {
    public static readonly Model = ChatGPTModel;
    private static readonly DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;

    private readonly apiKey: string;
    private textFormCallCounter = 0;
    private readonly apiEndpoint: string;
    private readonly defaultModel: string;
    private readonly proxyEndpoints: string[];
    private readonly rateLimitMaxWaitMs: number;
    private readonly suppressContentDiagnostics: boolean;
    private readonly tools: Map<string, { definition: OpenAITool; handler: ToolHandler }> = new Map();
    private toolContext: any = null;
    private readonly progress = new AsyncLocalStorage<AIProgressGuard>();
    private readonly modelCache: Map<string, ModelCacheEntry> = new Map();
    private readonly modelCacheTtlMs = 5 * 60 * 1000;
    private readonly maxRateLimitWaitRounds = 2;

    constructor(options: ChatGPTClientOptions = {}) {
        const apiKey = options.apiKey || config.openai.apiKey;
        const apiEndpoint = this.normalizeEndpoint(options.apiEndpoint || config.openai.apiEndpoint);
        const defaultModel = options.defaultModel || config.openai.defaultModel || '';
        const proxyEndpoints = this.normalizeEndpointList(options.proxyEndpoints || config.openai.proxyEndpoints || []);
        const rateLimitMaxWaitMs = typeof options.rateLimitMaxWaitMs === 'number'
            ? options.rateLimitMaxWaitMs
            : config.openai.rateLimitMaxWaitMs || (3 * 60 * 1000);

        if (!apiKey || !apiEndpoint) {
            throw new Error('OpenAI configuration is missing in config.ts');
        }

        this.apiKey = apiKey;
        this.apiEndpoint = apiEndpoint;
        this.defaultModel = defaultModel;
        this.proxyEndpoints = proxyEndpoints.filter((entry) => entry !== this.apiEndpoint);
        this.rateLimitMaxWaitMs = Math.max(15_000, Math.round(rateLimitMaxWaitMs));
        this.suppressContentDiagnostics = options.suppressContentDiagnostics === true;
    }

    public registerTool(definition: OpenAITool, handler: ToolHandler): void {
        this.tools.set(definition.function.name, { definition, handler });
        this.debugToolCall('registered', {
            name: definition.function.name,
            totalRegisteredTools: this.tools.size,
        });
    }

    public setToolContext(context: any): void {
        this.toolContext = context;
    }

    public clearTools(): void {
        this.debugToolCall('cleared', { totalRegisteredTools: this.tools.size });
        this.tools.clear();
        this.toolContext = null;
    }

    public async getAvailableModels(options?: { apiEndpoint?: string; apiKey?: string; forceRefresh?: boolean }): Promise<string[]> {
        const models = await this.getAvailableModelCatalog(options);
        return models.map(model => model.id);
    }

    public async getAvailableModelCatalog(options?: { apiEndpoint?: string; apiKey?: string; forceRefresh?: boolean }): Promise<AvailableModel[]> {
        const auth = this.resolveAuth(options);
        const cacheKey = this.getCacheKey(auth);
        const cached = this.modelCache.get(cacheKey);

        if (!options?.forceRefresh && cached && Date.now() - cached.fetchedAt < this.modelCacheTtlMs) {
            return cached.models;
        }

        try {
            const client = this.createClient(auth);
            const response = await client.models.list();
            const models = this.groupModelEntries(response.data as Array<{ id?: string; created?: number; owned_by?: string; count?: number }>);

            this.modelCache.set(cacheKey, {
                models,
                fetchedAt: Date.now(),
            });

            return models;
        } catch (error) {
            if (!this.suppressContentDiagnostics) console.error('Failed to load model list from OpenAI-compatible endpoint:', error);
            return cached?.models ?? [];
        }
    }

    public async resolveModel(options?: ChatOptions): Promise<string> {
        const [auth] = this.resolveAuthCandidates(options);
        const candidates = await this.resolveModelCandidates(options, auth);
        return candidates[0] || this.defaultModel;
    }

    public async resolveModelCandidates(options?: ChatOptions, authOverride?: ClientAuth): Promise<string[]> {
        const auth = authOverride || this.resolveAuth(options);
        const preferredModels = this.normalizeModelSelections(options?.model);
        if (options?.strictModel) {
            return [...new Set(preferredModels.length ? preferredModels : this.normalizeModelSelections(this.defaultModel))];
        }
        const availableModels = await this.getAvailableModels(auth);
        const candidates: string[] = [];

        const pushCandidate = (model: string): void => {
            const normalized = this.normalizeModelSelection(model);
            if (!normalized || normalized === ChatGPTModel.Auto || candidates.includes(normalized)) {
                return;
            }
            candidates.push(normalized);
        };

        for (const preferredModel of preferredModels) {
            if (availableModels.length === 0 || availableModels.includes(preferredModel)) {
                pushCandidate(preferredModel);
            }
        }

        for (const preferredModel of preferredModels) {
            pushCandidate(preferredModel);
        }

        if (this.defaultModel && (availableModels.length === 0 || availableModels.includes(this.defaultModel) || candidates.length === 0)) {
            pushCandidate(this.defaultModel);
        }

        for (const availableModel of availableModels) {
            pushCandidate(availableModel);
        }

        if (candidates.length === 0 && this.defaultModel) {
            pushCandidate(this.defaultModel);
        }

        return candidates;
    }

    public async sendMessage(
        messages: OpenAIChatCompletionMessage[],
        options?: ChatOptions,
        toolRound = 0
    ): Promise<OpenAIChatCompletionResponse> {
        return runAIRequestWithPriority(options?.priority, () =>
            this.withProgress(() => this.sendMessageInternal(messages, options, toolRound, 0), () => ({
                id: 'local-loop-stop', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: this.defaultModel,
                choices: [{ index: 0, message: { role: 'assistant', content: this.progress.getStore()?.stopMessage ?? AI_LOOP_STOP_MESSAGE }, finish_reason: 'stop' }],
            })));
    }

    public async streamMessage(
        messages: OpenAIChatCompletionMessage[],
        onChunkReceive: (chunk: OpenAIChatCompletionChunk) => void,
        options?: ChatOptions,
        toolRound = 0
    ): Promise<void> {
        return runAIRequestWithPriority(options?.priority, () =>
            this.withProgress(() => this.streamMessageInternal(messages, onChunkReceive, options, toolRound, 0), () => {
                onChunkReceive({ id: 'local-loop-stop', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: this.defaultModel,
                    choices: [{ index: 0, delta: { content: '\n\n' + (this.progress.getStore()?.stopMessage ?? AI_LOOP_STOP_MESSAGE) }, finish_reason: 'stop' }] });
            }));
    }

    public async streamResponse(
        messages: OpenAIChatCompletionMessage[],
        onDeltaReceive: (delta: ResponseApiStreamDelta) => void,
        options?: ChatOptions,
        toolRound = 0
    ): Promise<void> {
        const turn: ResponseTurn = { calls: new Set() };
        if (options?.discordAnswer) {
            turn.answer = new DiscordAnswer();
            if (typeof options.discordAnswer === 'object') {
                turn.answer.addToolOutput('web_search', options.discordAnswer.searchEvidence);
            }
            options = { ...options, requireCompletedResponse: true, suppressToolTurnText: true };
        }
        return runAIRequestWithPriority(options?.priority, () =>
            this.withProgress(() => this.streamResponseInternal(messages, onDeltaReceive, options, toolRound, 0, turn), () => {
                if (turn.answer) throw new AIRequestBudgetError('AI tool loop stopped');
                onDeltaReceive({ type: 'text', text: '\n\n' + (this.progress.getStore()?.stopMessage ?? AI_LOOP_STOP_MESSAGE) });
            }));
    }

    private withProgress<T>(work: () => Promise<T>, onStopped: () => T): Promise<T> {
        return this.progress.run(new AIProgressGuard(), async () => {
            try { return await work(); }
            catch (error) {
                if (!(error instanceof AIProgressStalledError)) throw error;
                this.debugToolCall('progress-stalled', { reason: error.message });
                return onStopped();
            }
        });
    }

    /** 利用統計への記録（共通層の一元計数）。失敗してもリクエスト処理は壊さない。 */
    private recordUsage(options: ChatOptions | undefined, model: string,
        usage: { inputTokens?: number; outputTokens?: number; cachedTokens?: number | null; generatedSeconds?: number }): void {
        void recordAIUsage({
            guildId: options?.usageContext?.guildId ?? undefined,
            purpose: options?.usageContext?.purpose || 'other',
            model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedTokens: usage.cachedTokens ?? null,
            generatedSeconds: usage.generatedSeconds,
        }).catch(() => undefined);
    }

    private async invokeTool(name: string, args: unknown, handler: ToolHandler): Promise<string | object> {
        const result = await handler(args, this.toolContext);
        this.progress.getStore()?.record(name, args, result);
        return result;
    }

    private async sendMessageInternal(
        messages: OpenAIChatCompletionMessage[],
        options: ChatOptions | undefined,
        toolRound: number,
        rateLimitRound: number,
        route?: ModelRoute,
    ): Promise<OpenAIChatCompletionResponse> {
        this.throwIfAborted(options?.signal);

        const authCandidates = route ? [route.auth] : this.resolveAuthCandidates(options);
        if (authCandidates.length === 0) {
            throw new Error('No compatible model could be resolved from the configured endpoint.');
        }

        let lastError: unknown = null;
        const rateLimitWaits: RateLimitWaitInfo[] = [];

        for (const auth of authCandidates) {
            const modelCandidates = route ? [route.model] : await this.resolveModelCandidates(options, auth);
            if (modelCandidates.length === 0) {
                continue;
            }

            const client = this.createClient(auth);
            for (const model of modelCandidates) {
                let executedTools = false;
                try {
                    const payload = this.buildRequestPayload(messages, options, model, false, Array.from(this.tools.values()).map(tool => tool.definition), toolRound);
                    this.notifyPrefillStart(options, toolRound, payload);
                    const response = await client.chat.completions.create(
                        payload as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
                        { signal: options?.signal, ...(options?.requestBudget ? { maxRetries: 0 } : {}) },
                    );
                    this.throwIfAborted(options?.signal);
                    const typedResponse = response as unknown as OpenAIChatCompletionResponse;
                    const identity = this.checkResponseModel(options, model, [typedResponse.model]);
                    this.recordUsage(options, identity.state === 'unreported' ? 'unverified' : identity.reported, chatUsageOf(typedResponse));

                    const toolCalls = typedResponse.choices[0]?.message?.tool_calls ?? [];
                    if (toolCalls.length > 0) {
                        if (options?.disableTools || toolRound >= (options?.maxToolRounds ?? Infinity)) {
                            throw new AIRequestBudgetError('unexpected or excessive tool calls');
                        }
                        this.progress.getStore()?.assertToolsAllowed();
                        executedTools = true;
                        const nextMessages = await this.executeToolCalls(toolCalls, messages, options, toolRound + 1);
                        const completed = this.completedToolAnswer(options, toolCalls, nextMessages);
                        if (completed !== undefined) return {
                            ...typedResponse, choices: [{ index: 0, message: { role: 'assistant', content: completed }, finish_reason: 'stop' }],
                        };
                        return await this.sendMessageInternal(nextMessages, options, toolRound + 1, 0, {auth, model});
                    }

                    for (const choice of typedResponse.choices) {
                        if (typeof choice.message.content === 'string') choice.message.content = stripToolProtocolText(choice.message.content);
                    }
                    const text = typedResponse.choices[0]?.message?.content;
                    if (this.progress.getStore()?.stalled && (typeof text !== 'string' || !text.trim())) throw new AIProgressStalledError();
                    if (typeof text === 'string') this.progress.getStore()?.observe(text + '\n', 'text');
                    return typedResponse;
                } catch (error) {
                    this.throwIfAborted(options?.signal);
                    if (executedTools || error instanceof ResponseModelError || error instanceof AIProgressStalledError
                        || error instanceof AIRequestBudgetError) throw error;
                    lastError = error;
                    const rateLimitInfo = this.buildRateLimitWaitInfo(error, options, auth.apiEndpoint, model);
                    if (rateLimitInfo) {
                        rateLimitWaits.push(rateLimitInfo);
                    }
                    if (options?.fallbackOnLimitOnly && !this.isModelLimitError(error)) {
                        break;
                    }
                }
            }
        }

        if (rateLimitWaits.length > 0 && rateLimitRound < (options?.maxRateLimitRounds ?? this.maxRateLimitWaitRounds)) {
            const nextWait = rateLimitWaits.reduce((best, current) => current.waitMs < best.waitMs ? current : best);
            await this.notifyRateLimitWait(options, nextWait, rateLimitRound + 1);
            await this.sleep(nextWait.waitMs);
            return this.sendMessageInternal(messages, options, toolRound, rateLimitRound + 1, route);
        }

        throw lastError instanceof Error
            ? lastError
            : new Error('No model candidate succeeded.');
    }

    private async streamMessageInternal(
        messages: OpenAIChatCompletionMessage[],
        onChunkReceive: (chunk: OpenAIChatCompletionChunk) => void,
        options: ChatOptions | undefined,
        toolRound: number,
        rateLimitRound: number,
        route?: ModelRoute,
    ): Promise<void> {
        this.throwIfAborted(options?.signal);

        const authCandidates = route ? [route.auth] : this.resolveAuthCandidates(options);
        if (authCandidates.length === 0) {
            throw new Error('No compatible model could be resolved from the configured endpoint.');
        }

        const toolDefinitions = options?.disableTools || toolRound >= (options?.maxToolRounds ?? Infinity)
            ? [] : Array.from(this.tools.values()).map(tool => tool.definition)
                .filter(tool => !options?.allowedToolNames || options.allowedToolNames.includes(tool.function.name));
        let lastError: unknown = null;
        const rateLimitWaits: RateLimitWaitInfo[] = [];

        for (const auth of authCandidates) {
            const modelCandidates = route ? [route.model] : await this.resolveModelCandidates(options, auth);
            if (modelCandidates.length === 0) {
                continue;
            }

            const client = this.createClient(auth);
            for (const model of modelCandidates) {
                let executedTools = false;
                const toolCallsBuffer: Map<number, ToolCallBufferItem> = new Map();
                const protocol = new ToolProtocolTextFilter();
                let pendingText = '';
                const reportedModels = new Set<string>();
                let lastChunk: OpenAIChatCompletionChunk | undefined;
                let emittedChunk = false;
                let emittedText = false;
                // 利用統計: 最終チャンクの usage / timings を捕捉し、成功時に1回だけ記録する。
                let capturedUsage: OpenAIChatCompletionChunk['usage'];
                let capturedTimings: OpenAIChatCompletionChunk['timings'];
                let usageRecorded = false;
                const flushUsage = (): void => {
                    if (usageRecorded || !capturedUsage) return;
                    usageRecorded = true;
                    this.recordUsage(options, model, chatUsageOf({ usage: capturedUsage, timings: capturedTimings }));
                };

                try {
                    const payload = this.buildRequestPayload(messages,
                        options ? { ...options, includeUsage: true } : { includeUsage: true },
                        model, true, toolDefinitions, toolRound);
                    this.notifyPrefillStart(options, toolRound, payload);
                    const stream = await client.chat.completions.create(
                        payload as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
                        { signal: options?.signal, ...(options?.requestBudget ? { maxRetries: 0 } : {}) },
                    );

                    for await (const chunk of stream as AsyncIterable<unknown>) {
                        this.throwIfAborted(options?.signal);
                        emittedChunk = true;

                        const typedChunk = chunk as OpenAIChatCompletionChunk;
                        if (typeof typedChunk.model === 'string') reportedModels.add(typedChunk.model);
                        lastChunk = typedChunk;
                        const strataPrefill = ChatGPTClient.strataPrefillOf(chunk);
                        if (strataPrefill) this.notifyPrefillProgress(options, toolRound, strataPrefill);
                        if (typedChunk.usage) capturedUsage = typedChunk.usage;
                        if (typedChunk.timings) {
                            capturedTimings = typedChunk.timings;
                            this.notifyPrefillTiming(options, toolRound, typedChunk.timings);
                        }
                        // Nonstandard Strata progress/telemetry chunks may omit choices entirely.
                        if (!Array.isArray(typedChunk.choices)) continue;
                        const deltaToolCalls = typedChunk.choices[0]?.delta?.tool_calls;

                        if (deltaToolCalls) {
                            for (const toolCall of deltaToolCalls) {
                                const existing = toolCallsBuffer.get(toolCall.index) || { arguments: '' };
                                if (toolCall.id) existing.id = toolCall.id;
                                if (toolCall.function?.name) existing.name = toolCall.function.name;
                                if (toolCall.function?.arguments) existing.arguments += toolCall.function.arguments;
                                toolCallsBuffer.set(toolCall.index, existing);
                                this.notifyToolCallDelta(options, { ...existing, outputIndex: toolCall.index,
                                    callId: existing.id ?? '', name: existing.name ?? '' }, toolRound + 1, false);
                            }
                        }

                        for (const choice of typedChunk.choices) {
                            const delta = choice.delta;
                            if (delta.content) delta.content = protocol.push(delta.content);
                            if (delta.content) { emittedText = true; this.progress.getStore()?.observe(delta.content, 'text'); }
                            if (options?.suppressToolTurnText && delta.content) {
                                pendingText += delta.content;
                                delta.content = '';
                            }
                            if (delta.reasoning_content || delta.reasoning) this.progress.getStore()?.observe(delta.reasoning_content || delta.reasoning || '', 'thinking');
                        }
                        onChunkReceive(typedChunk);
                    }

                    this.checkResponseModel(options, model, [...reportedModels]);
                    const tail = protocol.finish();
                    if (tail) {
                        emittedText = true;
                        this.progress.getStore()?.observe(tail, 'text');
                        if (options?.suppressToolTurnText) pendingText += tail;
                        else onChunkReceive({ id: lastChunk?.id || 'text-tail', object: 'chat.completion.chunk', created: lastChunk?.created || 0, model,
                            choices: [{ index: 0, delta: { content: tail }, finish_reason: null }] });
                    }
                    if (toolCallsBuffer.size > 0) {
                        if (!toolDefinitions.length) throw new AIRequestBudgetError('unexpected tool calls');
                        this.progress.getStore()?.assertToolsAllowed();
                        executedTools = true;
                        const nextMessages = await this.executeToolCallsFromBuffer(toolCallsBuffer, messages, options, toolRound + 1);
                        const completed = this.completedToolAnswer(options, Array.from(toolCallsBuffer.values()).map(call => ({
                            id: call.id || '', type: 'function' as const, function: { name: call.name || '', arguments: call.arguments },
                        })), nextMessages);
                        if (completed !== undefined) {
                            onChunkReceive({ id: lastChunk?.id || 'tool-completed', object: 'chat.completion.chunk', created: lastChunk?.created || 0, model,
                                choices: [{ index: 0, delta: { content: completed }, finish_reason: 'stop' }] });
                            flushUsage();
                            return;
                        }
                        await this.streamMessageInternal(nextMessages, onChunkReceive, options, toolRound + 1, 0, {auth, model});
                    } else if (this.progress.getStore()?.stalled && !emittedText) {
                        throw new AIProgressStalledError();
                    } else if (this.forcedToolForRound(options, toolDefinitions, toolRound)) {
                        throw new Error(`Required tool was not called: ${this.forcedToolForRound(options, toolDefinitions, toolRound)}`);
                    }

                    if (options?.suppressToolTurnText && !toolCallsBuffer.size && !protocol.detected && pendingText) {
                        onChunkReceive({ id: lastChunk?.id || 'final-text', object: 'chat.completion.chunk', created: lastChunk?.created || 0, model,
                            choices: [{ index: 0, delta: { content: pendingText }, finish_reason: 'stop' }] });
                    }

                    flushUsage();
                    return;
                } catch (error) {
                    this.throwIfAborted(options?.signal);
                    if (executedTools || error instanceof ResponseModelError || error instanceof AIProgressStalledError
                        || error instanceof AIRequestBudgetError) throw error;
                    lastError = error;
                    if (emittedChunk) {
                        break;
                    }

                    const rateLimitInfo = this.buildRateLimitWaitInfo(error, options, auth.apiEndpoint, model);
                    if (rateLimitInfo) {
                        rateLimitWaits.push(rateLimitInfo);
                    }
                    if (options?.fallbackOnLimitOnly && !this.isModelLimitError(error)) {
                        break;
                    }
                }
            }
        }

        if (rateLimitWaits.length > 0 && rateLimitRound < (options?.maxRateLimitRounds ?? this.maxRateLimitWaitRounds)) {
            const nextWait = rateLimitWaits.reduce((best, current) => current.waitMs < best.waitMs ? current : best);
            await this.notifyRateLimitWait(options, nextWait, rateLimitRound + 1);
            await this.sleep(nextWait.waitMs);
            return this.streamMessageInternal(messages, onChunkReceive, options, toolRound, rateLimitRound + 1, route);
        }

        throw lastError instanceof Error
            ? lastError
            : new Error('No model candidate succeeded.');
    }

    private async streamResponseInternal(
        messages: OpenAIChatCompletionMessage[],
        onDeltaReceive: (delta: ResponseApiStreamDelta) => void,
        options: ChatOptions | undefined,
        toolRound: number,
        rateLimitRound: number,
        turn: ResponseTurn,
        previousResponseId?: string,
        responseInput?: any[],
        recovery = 0,
        finalizeOnly = false,
        replayInput?: any[],
    ): Promise<void> {
        this.throwIfAborted(options?.signal);

        const authCandidates = turn.route ? [turn.route.auth] : this.resolveAuthCandidates(options);
        if (authCandidates.length === 0) {
            throw new Error('No compatible model could be resolved from the configured endpoint.');
        }

        const toolDefinitions = finalizeOnly || options?.disableTools || toolRound >= (options?.maxToolRounds ?? Infinity)
            ? [] : Array.from(this.tools.values()).map(tool => tool.definition)
                .filter(tool => !options?.allowedToolNames || options.allowedToolNames.includes(tool.function.name));
        let lastError: unknown = null;
        const rateLimitWaits: RateLimitWaitInfo[] = [];

        for (const auth of authCandidates) {
            const modelCandidates = turn.route ? [turn.route.model] : await this.resolveModelCandidates(options, auth);
            if (modelCandidates.length === 0) {
                continue;
            }

            for (const model of modelCandidates) {
                let emittedDelta = false;
                let emittedText = false;
                let executedTools = false;

                try {
                    let currentInput = responseInput ?? this.convertChatMessagesToResponseInput(messages);
                    let requestOptions = (recovery === 1 || (finalizeOnly && recovery > 1)) && options ? { ...options, reasoningEffort: 'none' as const,
                        chatTemplateKwargs: { ...options.chatTemplateKwargs, enable_thinking: false },
                        ...(finalizeOnly ? {maxTokens: Math.min(options.maxTokens ?? 2048, 2048)} : {}) } : options;
                    if (requestOptions?.responseContextTokens) {
                        const fitted = fitResponseContext(currentInput, toolDefinitions, requestOptions.responseContextTokens,
                            requestOptions.maxTokens ?? 1024);
                        currentInput = fitted.input;
                        requestOptions = { ...requestOptions, maxTokens: fitted.maxTokens };
                    }
                    const payload = this.buildResponseApiPayload(
                        currentInput,
                        requestOptions,
                        model,
                        toolDefinitions,
                        previousResponseId,
                        toolRound,
                    );
                    this.debugToolCall('request', {
                        api: 'responses',
                        requestLabel: options?.requestLabel || 'chatgpt-request',
                        model,
                        round: toolRound,
                        registeredTools: toolDefinitions.map(tool => tool.function.name),
                        toolChoice: this.progress.getStore()?.stalled ? 'none' : toolDefinitions.length > 0
                            ? (this.forcedToolForRound(options, toolDefinitions, toolRound) || 'auto')
                            : 'none',
                    });
                    this.notifyPrefillStart(options, toolRound, payload);
                    const requestStarted = Date.now();
                    let firstContentReceived = false;
                    // Strata's Ornith XML-template begins inside a think block but streams
                    // every token as content. Split it here until Strata sends native reasoning.
                    const thinkingStream = requestOptions?.chatTemplateKwargs?.enable_thinking === true
                        && /ornith/i.test(model) ? new ThinkingStreamDemux() : null;
                    let pendingText = '';
                    let usage: Extract<ResponseApiStreamDelta, {type: 'usage'}> | undefined;
                    let announcedAnswer = false;
                    const deliverDelta = (delta: ResponseApiStreamDelta): void => {
                        if (toolRound > 0 && delta.type !== 'usage' && !firstContentReceived) {
                            firstContentReceived = true;
                            this.debugToolCall('continuation-first-delta', {round: toolRound, waitMs: Date.now() - requestStarted, type: delta.type});
                        }
                        if (delta.type === 'usage') {
                            usage = delta;
                            return;
                        }
                        if (delta.type === 'text' && delta.text.trim()) emittedText = true;
                        this.progress.getStore()?.observe(delta.text, delta.type);
                        emittedDelta = true;
                        if (options?.suppressToolTurnText && delta.type === 'text') {
                            pendingText += delta.text;
                            if (!announcedAnswer && delta.text.trim()) {
                                announcedAnswer = true;
                                options.onBufferedAnswer?.(toolRound);
                            }
                        } else onDeltaReceive(delta);
                    };
                    const result = await this.streamResponseApiPayload(auth, payload, (delta) => {
                        for (const item of thinkingStream ? thinkingStream.push(delta) : [delta]) deliverDelta(item);
                    }, options?.signal, (call, complete) => {
                        if (!turn.answer || toolDefinitions.some(tool => tool.function.name === call.name)) {
                            this.notifyToolCallDelta(options, call, toolRound + 1, complete);
                        }
                    },
                    progress => this.notifyPrefillProgress(options, toolRound, progress),
                    timings => this.notifyPrefillTiming(options, toolRound, timings),
                    toolRound === 0 && !previousResponseId &&
                    (model === 'Gemma-4-E4B-it-QAT-Native' || model === 'NVIDIA-Nemotron-3.5-Bolt-E4B') &&
                    isScopedNativeTextInput(payload.input) ? options?.staffGemmaPrefixScope : undefined,
                     Boolean(options?.requestBudget), options?.requireCompletedResponse).catch(error => {
                        if (options?.responseContextTokens && recovery < 2 && error instanceof Error
                            && error.message === 'Model response ended without a completed event') return null;
                        throw error;
                    });
                    if (result === null) {
                        // After tools, an uncommitted stream may not authorize more tool calls.
                        turn.route ??= { auth, model };
                        const recoveringAnswer = Boolean(turn.answer && toolRound > 0 && replayInput);
                        const retryInput = recoveringAnswer
                            ? replayInput!.filter(item => item?.type !== 'reasoning') : replayInput ?? currentInput;
                        return this.streamResponseInternal(messages, onDeltaReceive, options,
                            toolRound, 0, turn, undefined, retryInput, recovery + 1, finalizeOnly || recoveringAnswer,
                            replayInput ? retryInput : undefined);
                    }
                    const identity = this.checkResponseModel(options, model, result.reportedModels);
                    if (usage) {
                        this.recordUsage(options, identity.state === 'verified' || identity.state === 'alias'
                            ? identity.reported : 'unverified', {
                            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
                            cachedTokens: usage.cachedInputTokens ?? null, generatedSeconds: usage.generatedSeconds,
                        });
                        onDeltaReceive(usage);
                    }
                    turn.route ??= { auth, model };
                    for (const item of thinkingStream?.finish() ?? []) deliverDelta(item);
                    this.throwIfAborted(options?.signal);

                    // Some models answer with `{ "tool_name": ..., "params": ... }`
                    // as text. Convert exactly that unambiguous shape into a real
                    // call for this round; anything else keeps the old behavior.
                    const converted = this.textFormToolCall(result, pendingText, toolDefinitions, toolRound, options);
                    const functionCalls = converted ? [converted.call] : result.functionCalls;
                    const outputItems = converted ? converted.outputItems : result.outputItems;
                    const draft = converted ? converted.remainingText : pendingText;
                    const bufferedAnswer = turn.answer && !functionCalls.length
                        ? (result.ambiguousText ? '' : turn.answer.finish(draft) ?? '') : draft;

                    const requiredTool = this.forcedToolForRound(options, toolDefinitions, toolRound);
                    if (options?.responseContextTokens && !functionCalls.length &&
                        (!bufferedAnswer.trim() || result.hasToolProtocol || requiredTool ||
                            (options.responseTextAccepted && !options.responseTextAccepted(bufferedAnswer)))) {
                        if (recovery < 2) return this.streamResponseInternal(messages, onDeltaReceive, options,
                            toolRound, 0, turn, undefined, [...(replayInput ?? currentInput), {role: 'system',
                                content: turn.answer && !requiredTool ? DISCORD_ANSWER_INSTRUCTION
                                    : '取得済みの結果を保持し、未完了の作業を続けてください。実行済みの操作を繰り返さないでください。'}],
                            recovery + 1, Boolean(turn.answer && !requiredTool));
                        if (!requiredTool) {
                            if (turn.answer) throw new DiscordAnswerError();
                            throw new Error('Model completed without a usable answer after recovery');
                        }
                    }
                    if (requiredTool && (functionCalls.length === 0 || (options?.requireCompletedResponse
                        && !functionCalls.some(call => call.name === requiredTool)))) {
                        throw new Error(`Required tool was not called: ${requiredTool}`);
                    }

                    if (turn.answer && !functionCalls.length && (result.hasToolProtocol || !bufferedAnswer)) {
                        // Retry the final writer, never the already executed tools.
                        if (options?.responseJsonFormat && !finalizeOnly && recovery < 2) {
                            return this.streamResponseInternal(messages, onDeltaReceive, options, toolRound, 0,
                                turn, undefined, [...(replayInput ?? currentInput),
                                    {role: 'system', content: DISCORD_ANSWER_INSTRUCTION}], recovery + 1, true);
                        }
                        throw new DiscordAnswerError();
                    }
                    // XML-only tool turns are not executable calls, but their preceding
                    // prose is still narration. Never release it to a live preview.
                    if (options?.suppressToolTurnText && !functionCalls.length
                        && !result.hasToolProtocol && bufferedAnswer) {
                        onDeltaReceive({ type: 'text', text: bufferedAnswer });
                    }

                    if (functionCalls.length > 0) {
                        if (!toolDefinitions.length || toolRound >= (options?.maxToolRounds ?? Infinity) ||
                            (options?.requestBudget && !options.responseContextTokens && functionCalls.length > 3)) {
                            throw new AIRequestBudgetError('unexpected or excessive tool calls');
                        }
                        this.progress.getStore()?.assertToolsAllowed();
                        this.debugToolCall('model-requested', {
                            api: 'responses',
                            round: toolRound + 1,
                            calls: functionCalls.map(call => ({
                                callId: call.callId,
                                name: call.name,
                                arguments: this.debugPreview(call.arguments),
                            })),
                        });
                        if (functionCalls.some(call => turn.calls.has(call.callId))) {
                            throw new AIRequestBudgetError('Model repeated an existing tool call ID');
                        }
                        for (const call of functionCalls) turn.calls.add(call.callId);
                        executedTools = true;
                        const toolOutputs = await this.executeResponseFunctionCalls(functionCalls, options, toolRound + 1);
                        for (const [index, call] of functionCalls.entries()) {
                            turn.answer?.addToolOutput(call.name, String(toolOutputs[index]?.output ?? ''));
                        }
                        if (toolOutputs.length > 0) {
                            const completed = options?.completeAfterTools?.(functionCalls.map((call, index) => ({
                                name: call.name, output: String(toolOutputs[index]?.output ?? ''),
                            })));
                            if (completed !== undefined) {
                                onDeltaReceive({ type: 'text', text: completed });
                                return;
                            }
                            // 一部のOpenAI互換APIは previous_response_id だけでは元の
                            // function_call名を復元できない。SDKが返した出力項目を含む
                            // 完全な会話入力を再送し、call_id/nameの対応を確実に保つ。
                            const continuationInput = [
                                ...(replayInput ?? currentInput),
                                ...outputItems.filter(item => !turn.answer || (item?.type !== 'message' && item?.type !== 'function_call')),
                                ...(turn.answer ? functionCalls.map(call => ({
                                    type: 'function_call', id: call.id, call_id: call.callId, name: call.name,
                                    arguments: call.arguments, status: 'completed',
                                })) : []),
                                ...toolOutputs,
                            ];
                            this.debugToolCall('continuation', {
                                api: 'responses',
                                round: toolRound + 1,
                                outputCount: toolOutputs.length,
                            });
                            await this.streamResponseInternal(
                                messages,
                                onDeltaReceive,
                                options,
                                toolRound + 1,
                                0,
                                turn,
                                options?.statefulResponses ? result.responseId ?? undefined : undefined,
                                options?.statefulResponses && result.responseId ? toolOutputs : continuationInput,
                                0,
                                false,
                                continuationInput,
                            );
                        }
                    } else {
                        if (this.progress.getStore()?.stalled && !emittedText) throw new AIProgressStalledError();
                        this.debugToolCall('model-finished-without-tool', {
                            api: 'responses',
                            requestLabel: options?.requestLabel || 'chatgpt-request',
                            round: toolRound,
                        });
                    }

                    return;
                } catch (error) {
                    this.throwIfAborted(options?.signal);
                    // A rejected response ID is safe to retry with the in-memory transcript:
                    // no tool was dispatched by this continuation.
                    const status = this.extractErrorStatus(error);
                    if (previousResponseId && replayInput && !emittedDelta && !executedTools &&
                        (status === 400 || status === 404) &&
                        /previous.response.id|previous response|response not found/i.test(error instanceof Error ? error.message : '')) {
                        return this.streamResponseInternal(messages, onDeltaReceive, options, toolRound,
                            rateLimitRound, turn, undefined, replayInput, recovery, finalizeOnly);
                    }
                    if (turn.answer && toolRound > 0 && replayInput && !executedTools && recovery === 0
                        && error instanceof ResponseStreamFailedError && !finalizeOnly) {
                        // The provider failed after earlier tools had already run.
                        // Recover with a fresh, read-only writer and the verified tool results,
                        // never by calling the tools again or trusting partial output.
                        console.warn('[AI] Responses tool continuation failed; retrying final answer with stored results');
                        const retryInput = replayInput.filter(item => item?.type !== 'reasoning');
                        return this.streamResponseInternal(messages, onDeltaReceive, options,
                            toolRound, 0, turn, undefined, retryInput, 1, true, retryInput);
                    }
                    if (executedTools || error instanceof DiscordAnswerError || error instanceof ResponseModelError || error instanceof AIProgressStalledError
                        || error instanceof AIRequestBudgetError) throw error;
                    lastError = error;
                    const modelLimitError = this.isModelLimitError(error);
                    this.debugToolCall('model-failed', {
                        api: 'responses',
                        requestLabel: options?.requestLabel || 'chatgpt-request',
                        model,
                        round: toolRound,
                        status: this.extractErrorStatus(error),
                        emittedDelta,
                        classifiedAsLimit: modelLimitError,
                        willFallback: !emittedDelta && (!options?.fallbackOnLimitOnly || modelLimitError),
                        error: error instanceof Error ? error.message : String(error),
                    });
                    if (emittedDelta) {
                        break;
                    }

                    const rateLimitInfo = this.buildRateLimitWaitInfo(error, options, auth.apiEndpoint, model);
                    if (rateLimitInfo) {
                        rateLimitWaits.push(rateLimitInfo);
                    }
                    if (options?.fallbackOnLimitOnly && !modelLimitError) {
                        break;
                    }
                }
            }
        }

        if (rateLimitWaits.length > 0 && rateLimitRound < (options?.maxRateLimitRounds ?? this.maxRateLimitWaitRounds)) {
            const nextWait = rateLimitWaits.reduce((best, current) => current.waitMs < best.waitMs ? current : best);
            await this.notifyRateLimitWait(options, nextWait, rateLimitRound + 1);
            await this.sleep(nextWait.waitMs);
            return this.streamResponseInternal(messages, onDeltaReceive, options, toolRound, rateLimitRound + 1, turn, previousResponseId, responseInput, recovery, finalizeOnly, replayInput);
        }

        throw lastError instanceof Error
            ? lastError
            : new Error('No Response API model candidate succeeded.');
    }

    private checkResponseModel(options: ChatOptions | undefined, requested: string, reported: readonly unknown[]): ResponseModel {
        const aliases = options?.modelAliases;
        const accepted = aliases && Object.hasOwn(aliases, requested) ? aliases[requested] : [];
        let identity = responseModel(requested, undefined);
        for (const value of reported) {
            if (typeof value !== 'string' || !value.trim()) continue;
            identity = responseModel(requested, value.trim(), accepted);
            if (identity.state === 'mismatch') break;
        }
        options?.onResponseModel?.(identity);
        if (identity.state === 'mismatch' && (options?.strictModel || options?.discordAnswer)) throw new ResponseModelError();
        return identity;
    }

    private resolveAuth(options?: ChatOptions): ClientAuth {
        return {
            apiEndpoint: this.normalizeEndpoint(options?.apiEndpoint || this.apiEndpoint),
            apiKey: options?.apiKey || this.apiKey,
        };
    }

    private resolveAuthCandidates(options?: ChatOptions): ClientAuth[] {
        const apiKey = options?.apiKey || this.apiKey;
        const explicitEndpoint = typeof options?.apiEndpoint === 'string' && options.apiEndpoint.trim().length > 0
            ? [options.apiEndpoint]
            : [];
        const extraEndpoints = Array.isArray(options?.apiEndpoints) ? options.apiEndpoints : [];
        const endpoints = explicitEndpoint.length > 0
            ? explicitEndpoint
            : [this.apiEndpoint, ...this.proxyEndpoints, ...extraEndpoints];

        return this.normalizeEndpointList(endpoints).map((apiEndpoint) => ({
            apiEndpoint,
            apiKey,
        }));
    }

    private normalizeModelSelection(model?: ModelSelection): string {
        if (model === undefined || model === null) {
            return ChatGPTModel.Auto;
        }

        const normalized = String(model).trim();
        return normalized.length > 0 ? normalized : ChatGPTModel.Auto;
    }

    private normalizeModelSelections(model?: ModelSelectionInput): string[] {
        if (Array.isArray(model)) {
            return model
                .map(entry => this.normalizeModelSelection(entry))
                .filter(entry => entry !== ChatGPTModel.Auto);
        }

        const normalized = this.normalizeModelSelection(model);
        return normalized === ChatGPTModel.Auto ? [] : [normalized];
    }

    private getCacheKey(auth: ClientAuth): string {
        return `${auth.apiEndpoint}::${auth.apiKey}`;
    }

    private normalizeEndpoint(endpoint: string): string {
        return endpoint.replace(/\/+$/, '');
    }

    private normalizeEndpointList(endpoints: string[]): string[] {
        const normalized: string[] = [];
        const seen = new Set<string>();

        for (const endpoint of endpoints) {
            const cleaned = typeof endpoint === 'string' ? this.normalizeEndpoint(endpoint.trim()) : '';
            if (!cleaned || seen.has(cleaned)) {
                continue;
            }
            seen.add(cleaned);
            normalized.push(cleaned);
        }

        return normalized;
    }

    private createClient(auth: ClientAuth, prefixScope?: StaffGemmaPrefixScope): OpenAI {
        return new OpenAI({ apiKey: auth.apiKey, baseURL: auth.apiEndpoint,
            ...(this.suppressContentDiagnostics ? {logLevel:'off' as const} : {}),
            fetch: async (input, init) => {
                const url=typeof input==='string' ? input : input instanceof URL ? input.href : input.url;
                const signed=prefixScope ? staffGemmaPrefixProof(url,init?.method??'GET',init?.body,prefixScope) : null;
                if(signed){
                    const headers=new Headers(init?.headers);
                    headers.set('X-Strata-Bot-Prefix',signed);
                    return normalizeProxyError(await fetch(input,{...init,headers,redirect:'error'}),auth.apiKey);
                }
                return normalizeProxyError(await fetch(input, init),auth.apiKey);
            },
        });
    }

    private buildResponseApiPayload(
        input: any[],
        options: ChatOptions | undefined,
        model: string,
        tools: OpenAITool[],
        previousResponseId?: string,
        toolRound = 0,
    ): Record<string, unknown> {
        const stalled = this.progress.getStore()?.stalled;
        const forcedTool = stalled ? null : this.forcedToolForRound(options, tools, toolRound);
        // A user-forced native Gemma call does not need a separate planning pass.
        // Follow-up synthesis keeps the user's requested Thinking level.
        if (forcedTool && model === 'Gemma-4-E4B-it-QAT-Native' && options &&
            !(options.staffGemmaPrefixScope && process.env.STAFF_GEMMA_PREFIX_KEYFILE)) {
            options = { ...options, reasoningEffort: 'none',
                chatTemplateKwargs: { ...options.chatTemplateKwargs, enable_thinking: false } };
        }
        return {
            model,
            input: stalled ? [...input, { role: 'system', content: AI_LOOP_FINALIZE_INSTRUCTION }] : input,
            ...(options?.level !== undefined ? { level: options.level } : {}),
            temperature: options?.temperature ?? 1.0,
            max_output_tokens: model === 'gemma4:12b-it-q4_K_M'
                ? Math.max(options?.maxTokens ?? 2048, 512)
                : options?.maxTokens ?? 1024,
            top_p: options?.topP ?? 1,
            stream: true,
            ...(options?.onPrefillProgress ? { return_progress: true } : {}),
            ...(options?.reasoningEffort
                ? { reasoning: { effort: options.reasoningEffort } }
                : {}),
            // RustingStrata defaults to thinking OFF unless explicitly enabled.
            // EndPoint's Responses->Chat adapter forwards this field unchanged.
            ...(options?.chatTemplateKwargs ? { chat_template_kwargs: options.chatTemplateKwargs } : {}),
            ...(options?.statefulResponses ? { store: true } : {}),
            // This provider prepends instructions to its tokenized prompt. Keep it byte-identical
            // for a new turn, a stored continuation and an in-memory replay.
            ...(options?.discordAnswer ? { instructions: DISCORD_ANSWER_INSTRUCTION } : {}),
            ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
            ...(options?.discordAnswer && options.responseJsonFormat && (toolRound > 0 || tools.length === 0)
                ? { text: { format: { type: 'json_object' } } } : {}),
            ...(tools.length > 0 ? {
                tools: this.convertToolsToResponseTools(tools),
                parallel_tool_calls: (!options?.requestBudget || !!options.responseContextTokens) && !stalled && !forcedTool,
                tool_choice: stalled ? 'none' : forcedTool ? { type: 'function', name: forcedTool } : 'auto',
            } : stalled ? { tool_choice: 'none' } : {}),
        };
    }

    private forcedToolForRound(options: ChatOptions | undefined, tools: OpenAITool[], toolRound: number): string | null {
        if (this.progress.getStore()?.stalled) return null;
        const name = options?.forceToolSequence?.[toolRound];
        return name && tools.some(tool => tool.function.name === name) ? name : null;
    }

    private convertChatMessagesToResponseInput(messages: OpenAIChatCompletionMessage[]): any[] {
        return messages
            .filter(message => message.role !== 'tool')
            .map(message => {
                const role = message.role === 'function' ? 'user' : message.role;
                // llama.cpp /v1/responses requires assistant history items to
                // explicitly identify themselves as output messages. Without
                // type=message it returns 400: Cannot determine type of 'item'.
                const messageType = role === 'assistant' ? { type: 'message' as const } : {};
                if (typeof message.content === 'string' || message.content === null) {
                    return {
                        ...messageType,
                        role,
                        content: message.content ?? '',
                    };
                }

                return {
                    ...messageType,
                    role,
                    content: message.content.map(part => {
                        if (part.type === 'video_url') return { type: 'input_video', video_url: part.video_url?.url ?? '' };
                        if (part.type === 'image_url') {
                            return {
                                type: 'input_image',
                                image_url: part.image_url?.url ?? '',
                                detail: part.image_url?.detail ?? 'auto',
                            };
                        }

                        return {
                            type: 'input_text',
                            text: part.text ?? '',
                        };
                    }),
                };
            });
    }

    private convertToolsToResponseTools(tools: OpenAITool[]): any[] {
        return tools.map(tool => ({
            type: 'function',
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
        }));
    }

    private async streamResponseApiPayload(
        auth: ClientAuth,
        payload: Record<string, unknown>,
        onDeltaReceive: (delta: ResponseApiStreamDelta) => void,
        signal?: AbortSignal,
        onToolCallDelta?: (call: ResponseFunctionCallItem, complete: boolean) => void,
        onPrefillProgress?: (progress: PrefillProgress) => void,
        onPrefillTiming?: (timings: unknown) => void,
        prefixScope?: StaffGemmaPrefixScope,
        boundedRequest = false,
        requireCompletedResponse = false,
    ): Promise<{ responseId: string | null; functionCalls: ResponseFunctionCallItem[]; outputItems: any[]; hasToolProtocol: boolean; reportedModels: string[]; ambiguousText: boolean }> {
        this.throwIfAborted(signal);
        const client = this.createClient(auth, prefixScope);
        const stream = await client.responses.create(
            payload as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
            { signal, ...(boundedRequest ? {maxRetries:0} : {}) },
        );
        let responseId: string | null = null;
        const reportedModels = new Set<string>();
        const functionCallsByKey = new Map<string, ResponseFunctionCallItem>();
        const outputItemsByIndex = new Map<number, any>();
        const protocol = new ToolProtocolTextFilter();
        const emitText = (text: string): void => {
            const visible = protocol.push(text);
            if (visible) onDeltaReceive({ type: 'text', text: visible });
        };
        const textDeltaItems = new Set<string>();
        const textItemIds = new Set<string>();
        const textIndices = new Set<number>();
        const textPartIndices = new Set<number>();
        const nonMessageIds = new Set<string>();
        const nonMessageIndices = new Set<number>();
        const thinkingDeltaItems = new Set<string>();
        const textKeys = (data: any): string[] => [data?.item_id, data?.item?.id, data?.output_index]
            .filter(key => key !== undefined && key !== null).map(String);
        const rememberText = (data: any): void => {
            for (const key of textKeys(data)) textDeltaItems.add(key);
            if (typeof data.item_id === 'string') textItemIds.add(data.item_id);
            if (typeof data.output_index === 'number') textIndices.add(data.output_index);
            if (typeof data.content_index === 'number') textPartIndices.add(data.content_index);
        };
        const sawText = (data: any): boolean => textKeys(data).some(key => textDeltaItems.has(key));

        const handleEvent = (data: any): void => {
            const strataPrefill = ChatGPTClient.strataPrefillOf(data);
            if (data?.timings) onPrefillTiming?.(data.timings);
            if (data?.response?.timings) onPrefillTiming?.(data.response.timings);
            if (strataPrefill) { onPrefillProgress?.(strataPrefill); return; }
            responseId = this.extractResponseId(data) ?? responseId;

            const eventType = typeof data?.type === 'string' ? data.type : '';
            const reported = data?.response?.model;
            if (typeof reported === 'string' && reported.trim()) reportedModels.add(reported.trim());
            if (eventType === 'response.completed' || eventType === 'response.incomplete') {
                const usage = data?.response?.usage;
                const tokenCount = (value: unknown): number | undefined =>
                    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
                const inputTokens = tokenCount(usage?.input_tokens);
                const outputTokens = tokenCount(usage?.output_tokens);
                const totalTokens = tokenCount(usage?.total_tokens);
                if (inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined) {
                    const timings = data?.timings ?? data?.response?.timings;
                    const speed = tokenCount(timings?.predicted_per_second);
                    const generated = tokenCount(timings?.decoded_timing_n ?? timings?.predicted_n);
                    const predictedMs = tokenCount(timings?.predicted_ms);
                    onDeltaReceive({
                        type: 'usage', inputTokens, outputTokens, totalTokens,
                        predictedTokens: generated, predictedPerSecond: speed,
                        cachedInputTokens: tokenCount(usage?.input_tokens_details?.cached_tokens),
                        generatedSeconds: predictedMs !== undefined && predictedMs > 0
                            ? predictedMs / 1000
                            : generated !== undefined && speed !== undefined && speed > 0
                                ? generated / speed : undefined,
                    });
                }
                if (Array.isArray(data?.response?.output)) {
                    data.response.output.forEach((item: any, index: number) => {
                        outputItemsByIndex.set(index, item);
                        const call = this.collectResponseFunctionCall({ item, output_index: index }, 'response.output_item.done', functionCallsByKey);
                        if (call) onToolCallDelta?.(call, true);
                    });
                }
            }
            const textDelta = this.extractResponseTextDelta(data, eventType);
            if (textDelta) {
                rememberText(data);
                emitText(textDelta);
            }

            const thinkingDelta = this.extractResponseThinkingDelta(data, eventType);
            if (thinkingDelta) {
                thinkingDeltaItems.add(String(data?.item_id ?? data?.output_index ?? 'default'));
                onDeltaReceive({ type: 'thinking', text: thinkingDelta });
            }

            // PEXは実行によってdeltaを省略し、done/output_item.doneにだけ完成文を
            // 入れる場合がある。deltaを既に受信したitemでは全文を再送せず、
            // deltaが無かったitemだけdoneをフォールバックとして通知する。
            if (eventType === 'response.output_text.done' && typeof data?.text === 'string') {
                if (!sawText(data)) {
                    rememberText(data);
                    emitText(data.text);
                }
            }

            if (eventType === 'response.reasoning_summary_text.done' && typeof data?.text === 'string') {
                const itemKey = String(data?.item_id ?? data?.output_index ?? 'default');
                if (!thinkingDeltaItems.has(itemKey)) {
                    thinkingDeltaItems.add(itemKey);
                    onDeltaReceive({ type: 'thinking', text: data.text });
                }
            }

            if (eventType === 'response.output_item.done' && data?.item?.type === 'reasoning') {
                const itemKey = String(data.item.id ?? data?.output_index ?? 'default');
                const summaryText = Array.isArray(data.item.summary)
                    ? data.item.summary
                        .map((entry: any) => typeof entry?.text === 'string' ? entry.text : '')
                        .filter(Boolean)
                        .join('\n')
                    : '';
                if (summaryText && !thinkingDeltaItems.has(itemKey)) {
                    thinkingDeltaItems.add(itemKey);
                    onDeltaReceive({ type: 'thinking', text: summaryText });
                }
            }

            if ((eventType === 'response.output_item.added' || eventType === 'response.output_item.done')
                && data?.item?.type && !isFinalResponseMessage(data.item)) {
                if (typeof data.item.id === 'string') nonMessageIds.add(data.item.id);
                if (typeof data.output_index === 'number') nonMessageIndices.add(data.output_index);
            }
            if (eventType === 'response.output_item.done' && data?.item) {
                const outputIndex = typeof data.output_index === 'number'
                    ? data.output_index
                    : outputItemsByIndex.size;
                outputItemsByIndex.set(outputIndex, data.item);
            }

            const call = this.collectResponseFunctionCall(data, eventType, functionCallsByKey);
            if (call) onToolCallDelta?.(call, eventType.endsWith('.done'));
        };

        let committed = false;
        for await (const event of stream as AsyncIterable<OpenAI.Responses.ResponseStreamEvent>) {
            this.throwIfAborted(signal);
            handleEvent(event);
            // A completed Responses event already includes final output and usage.
            // Do not wait for a delayed proxy EOF before executing tools/continuing.
            if (event.type === 'response.completed') committed = true;
            if (requireCompletedResponse && event.type === 'response.incomplete'
                && event.response.incomplete_details?.reason === 'content_filter') throw new Error('content_filter');
            if (requireCompletedResponse && event.type === 'response.failed') throw new ResponseStreamFailedError();
            if (event.type === 'response.completed' || event.type === 'response.incomplete') break;
        }
        if (requireCompletedResponse && !committed) throw new Error('Model response ended without a completed event');

        // Some compatible Responses endpoints omit output_text delta/done events
        // but still include the completed assistant message in response.output.
        // Recover that final text without re-emitting items already streamed.
        for (const [index, item] of Array.from(outputItemsByIndex.entries()).sort(([left], [right]) => left - right)) {
            if (!isFinalResponseMessage(item)) {
                if (typeof item?.id === 'string') nonMessageIds.add(item.id);
                nonMessageIndices.add(index);
                continue;
            }
            if (!Array.isArray(item.content)) continue;
            const itemKey = String(item.id ?? index);
            if (textDeltaItems.has(itemKey) || textDeltaItems.has(String(index))) continue;
            const text = item.content
                .filter((part: any) => part?.type === 'output_text' || part?.type === 'text')
                .map((part: any) => typeof part.text === 'string' ? part.text : '')
                .join('');
            if (!text) continue;
            rememberText({item_id:item.id,output_index:index});
            for (const [partIndex, part] of item.content.entries()) {
                if (part?.type === 'output_text' || part?.type === 'text') textPartIndices.add(partIndex);
            }
            emitText(text);
        }
        const tail = protocol.finish();
        if (tail) onDeltaReceive({ type: 'text', text: tail });

        const seenCalls = new Set<string>();
        const outputItems = Array.from(outputItemsByIndex.entries()).sort(([a], [b]) => a - b)
            .map(([, item]) => {
                if (item?.type !== 'message' || !Array.isArray(item.content)) return item;
                return { ...item, content: item.content.map((part: any) =>
                    typeof part.text === 'string' ? { ...part, text: stripToolProtocolText(part.text) } : part) };
            }).filter(item => {
                if (item?.type !== 'function_call' || typeof item.call_id !== 'string') return true;
                if (seenCalls.has(item.call_id)) return false;
                seenCalls.add(item.call_id); return true;
            });
        const calls = Array.from(functionCallsByKey.values());
        if (requireCompletedResponse && calls.some(call => !call.callId || !call.name || !call.complete)) {
            throw new Error('Model returned an incomplete tool call');
        }
        const uniqueCalls = new Map<string, ResponseFunctionCallItem>();
        for (const call of calls) {
            if (!call.callId || !call.name) continue;
            const existing = uniqueCalls.get(call.callId);
            if (existing && (existing.name !== call.name || existing.arguments !== call.arguments)) {
                throw new Error('Model returned conflicting tool calls');
            }
            uniqueCalls.set(call.callId, call);
        }
        return {
            responseId,
            hasToolProtocol: protocol.detected,
            functionCalls: [...uniqueCalls.values()],
            outputItems,
            reportedModels: [...reportedModels],
            ambiguousText: textItemIds.size > 1 || textIndices.size > 1 || textPartIndices.size > 1
                || [...textItemIds].some(id => nonMessageIds.has(id))
                || (!textItemIds.size && [...textIndices].some(index => nonMessageIndices.has(index))),
        };
    }

    /**
     * Conservative text-form tool call: only when this turn produced no
     * structured call, no XML tool protocol, and the answer is still buffered
     * (so the JSON block can be removed before any user sees it).
     */
    private textFormToolCall(
        result: { functionCalls: ResponseFunctionCallItem[]; outputItems: any[]; hasToolProtocol: boolean },
        pendingText: string,
        toolDefinitions: OpenAITool[],
        toolRound: number,
        options?: ChatOptions,
    ): { call: ResponseFunctionCallItem; outputItems: any[]; remainingText: string } | undefined {
        if (options?.nativeToolsOnly || !options?.suppressToolTurnText || result.functionCalls.length > 0
            || result.hasToolProtocol || !pendingText.trim()) return undefined;
        const converted = extractTextFormToolCall(pendingText, toolDefinitions.map(tool => tool.function.name));
        if (!converted) return undefined;
        const callId = `textform_${toolRound}_${++this.textFormCallCounter}`;
        const call: ResponseFunctionCallItem = {
            id: `fc_${callId}`,
            callId,
            name: converted.name,
            arguments: JSON.stringify(converted.params),
        };
        this.debugToolCall('model-requested-text-form', {
            api: 'responses',
            round: toolRound + 1,
            name: converted.name,
            arguments: this.debugPreview(call.arguments),
        });
        const stripBlock = (text: string): string => text.split(converted.raw).join('').trimEnd();
        const outputItems = result.outputItems.map((item: any) =>
            item?.type === 'message' && Array.isArray(item.content)
                ? { ...item, content: item.content.map((part: any) =>
                    typeof part?.text === 'string' ? { ...part, text: stripBlock(part.text) } : part) }
                : item);
        // The replayed conversation must contain the call the tool output answers.
        outputItems.push({
            id: call.id,
            type: 'function_call',
            status: 'completed',
            call_id: callId,
            name: converted.name,
            arguments: call.arguments,
        });
        return { call, outputItems, remainingText: converted.remainingText };
    }

    private extractResponseId(data: any): string | null {
        const directId = typeof data?.id === 'string' && data.id.startsWith('resp_') ? data.id : null;
        const responseId = typeof data?.response?.id === 'string' ? data.response.id : null;
        return responseId || directId;
    }

    private extractResponseTextDelta(data: any, eventType: string): string {
        // PEX Responses API は delta の後に done（全文）も返す。
        // done.text まで通知すると「6」+「6です。」のように回答が二重化するため、
        // ストリーミング表示には delta イベントだけを使用する。
        return eventType === 'response.output_text.delta' && typeof data?.delta === 'string'
            ? data.delta
            : '';
    }

    private extractResponseThinkingDelta(data: any, eventType: string): string {
        // PEX は reasoning/thinking 系イベントを複数の名前で返し得る。
        // 実機確認済みの response.reasoning_summary_text.delta を含め、
        // reasoning または thinking を含み末尾が .delta のイベントだけを拾う。
        // .done は完成済み全文なので対象外にし、二重加算を防ぐ。
        const isThinkingDelta = (eventType.includes('reasoning') || eventType.includes('thinking'))
            && eventType.endsWith('.delta');
        return isThinkingDelta && typeof data?.delta === 'string'
            ? data.delta
            : '';
    }

    private collectResponseFunctionCall(
        data: any,
        eventType: string,
        functionCallsByKey: Map<string, ResponseFunctionCallItem>
    ): ResponseFunctionCallItem | undefined {
        const item = data?.item;
        if ((eventType === 'response.output_item.added' || eventType === 'response.output_item.done') && item?.type === 'function_call') {
            const match = [...functionCallsByKey.entries()].find(([, call]) => {
                if (typeof item.call_id === 'string' && call.callId) return item.call_id === call.callId;
                if (typeof item.id === 'string' && call.id) return item.id === call.id;
                return typeof data.output_index === 'number' && call.outputIndex === data.output_index;
            });
            const key = match?.[0] ?? (item.call_id ? `call:${item.call_id}` : item.id ? `item:${item.id}` : `index:${data.output_index ?? functionCallsByKey.size}`);
            const existing: ResponseFunctionCallItem = functionCallsByKey.get(key) || {
                id: typeof item.id === 'string' ? item.id : undefined,
                callId: typeof item.call_id === 'string' ? item.call_id : '',
                name: typeof item.name === 'string' ? item.name : '',
                arguments: '',
            };
            if ((existing.name && item.name && existing.name !== item.name)
                || (existing.complete && item.arguments && existing.arguments !== item.arguments)) {
                throw new Error('Model returned conflicting tool calls');
            }
            existing.outputIndex = typeof data.output_index === 'number' ? data.output_index : existing.outputIndex;
            existing.id = typeof item.id === 'string' ? item.id : existing.id;
            existing.callId = typeof item.call_id === 'string' ? item.call_id : existing.callId;
            existing.name = typeof item.name === 'string' ? item.name : existing.name;
            if (typeof item.arguments === 'string' && (item.arguments || !existing.arguments)) existing.arguments = item.arguments;
            existing.complete ||= eventType.endsWith('.done');
            functionCallsByKey.set(key, existing);
            return existing;
        }

        if (eventType === 'response.function_call_arguments.delta' || eventType === 'response.function_call_arguments.done') {
            const match = [...functionCallsByKey.entries()].find(([, call]) => {
                if (typeof data.item_id === 'string' && call.id) return call.id === data.item_id;
                return typeof data.output_index === 'number' && call.outputIndex === data.output_index;
            });
            const key = match?.[0] ?? String(data.item_id ?? data.output_index ?? '0');
            const existing: ResponseFunctionCallItem = functionCallsByKey.get(key) || {
                id: typeof data.item_id === 'string' ? data.item_id : undefined,
                callId: '',
                name: '',
                arguments: '',
            };
            existing.outputIndex = typeof data.output_index === 'number' ? data.output_index : existing.outputIndex;
            if (typeof data.item_id === 'string') existing.id = data.item_id;
            if (eventType.endsWith('.done') && typeof data.arguments === 'string') {
                existing.complete = true;
                existing.arguments = data.arguments;
            } else if (typeof data.delta === 'string') {
                existing.arguments += data.delta;
            }
            functionCallsByKey.set(key, existing);
            return existing;
        }
    }

    private notifyPrefillStart(options: ChatOptions | undefined, round: number, payload: unknown): void {
        options?.requestBudget?.take();
        if (!options?.onPrefillStart) return;
        try {
            options.onPrefillStart({ round, estimatedPromptTokens: estimatePromptTokensFromPayload(payload) });
        } catch (error) { Logger.debug('[ChatGPTClient] onPrefillStart callback failed:', error); }
    }

    private notifyPrefillProgress(options: ChatOptions | undefined, round: number, progress: PrefillProgress): void {
        const { done, total } = progress;
        if (!options?.onPrefillProgress) return;
        if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return;
        try {
            options.onPrefillProgress({ round, ...progress });
        } catch (error) { Logger.debug('[ChatGPTClient] onPrefillProgress callback failed:', error); }
    }

    private notifyPrefillTiming(options: ChatOptions | undefined, round: number, raw: unknown): void {
        if (!options?.onPrefillTiming) return;
        const timing = prefillTimingOf(raw);
        if (!timing) return;
        try { options.onPrefillTiming({ round, ...timing }); }
        catch (error) { Logger.debug('[ChatGPTClient] onPrefillTiming callback failed:', error); }
    }

    /** Chat chunk / Responses イベントから Strata の実 prefill 進捗を取り出す（無ければ null）。 */
    private static strataPrefillOf(data: unknown): PrefillProgress | null {
        type Payload = { done?: unknown; total?: unknown; layer?: { index?: unknown; count?: unknown } };
        const d = data as (Payload & { strata?: { prefill?: Payload }; type?: unknown }) | null;
        const pf = d?.strata?.prefill ?? (d?.type === 'response.prefill_progress' ? d : null);
        if (!pf || typeof pf.done !== 'number' || typeof pf.total !== 'number') return null;
        const index = pf.layer?.index, count = pf.layer?.count;
        const layer = typeof index === 'number' && typeof count === 'number'
            && Number.isSafeInteger(index) && Number.isSafeInteger(count) && index > 0 && index <= count
            ? { index, count } : undefined;
        return { done: pf.done, total: pf.total, ...(layer ? { layer } : {}) };
    }

    private notifyToolCallDelta(options: ChatOptions | undefined, call: ResponseFunctionCallItem,
        round: number, complete: boolean): void {
        if (!call.name || !options?.onToolCallDelta) return;
        try {
            options.onToolCallDelta({ name: call.name, round, callId: call.callId || undefined,
                itemId: call.id, index: call.outputIndex,
                arguments: options.discordAnswer ? undefined : toolStepArguments(call.name, call.arguments),
                argumentCharacters: call.arguments.length, argumentsComplete: complete });
        } catch (error) { Logger.debug('[ChatGPTClient] onToolCallDelta callback failed:', error); }
    }

    private async executeResponseFunctionCalls(
        functionCalls: ResponseFunctionCallItem[],
        options?: ChatOptions,
        round = 1,
    ): Promise<any[]> {
        return executeToolBatch(functionCalls, call => call.name, call => call.arguments, async functionCall => {
            const toolEntry = this.tools.get(functionCall.name);
            if (!toolEntry || (options?.allowedToolNames && !options.allowedToolNames.includes(functionCall.name))) {
                this.progress.getStore()?.record(functionCall.name, functionCall.arguments, `Error: Tool not found: ${functionCall.name}`);
                this.debugToolCall('not-found', {
                    api: 'responses',
                    name: functionCall.name,
                    callId: functionCall.callId,
                    round,
                });
                await this.notifyToolStep(options, {
                    phase: 'failed',
                    name: functionCall.name,
                    callId: functionCall.callId,
                    round,
                    error: `Tool not found: ${functionCall.name}`,
                });
                return {
                    type: 'function_call_output',
                    call_id: functionCall.callId,
                    output: `Error: Tool not found: ${functionCall.name}`,
                };
            }

            try {
                this.throwIfAborted(options?.signal);
                this.debugToolCall('executing', {
                    api: 'responses',
                    name: functionCall.name,
                    callId: functionCall.callId,
                    round,
                    arguments: this.debugPreview(functionCall.arguments),
                });
                await this.notifyToolStep(options, { phase: 'started', name: functionCall.name, round, callId: functionCall.callId, arguments: toolStepArguments(functionCall.name, functionCall.arguments) });
                const args = functionCall.arguments ? JSON.parse(functionCall.arguments) : {};
                const result = await this.invokeTool(functionCall.name, args, toolEntry.handler);
                this.throwIfAborted(options?.signal);
                this.debugToolCall('executed', {
                    api: 'responses',
                    name: functionCall.name,
                    callId: functionCall.callId,
                    round,
                    result: this.debugPreview(result),
                });
                const reportedError = toolResultError(result);
                await this.notifyToolStep(options, { phase: reportedError ? 'failed' : 'completed', error: reportedError, resultSummary: toolResultSummary(functionCall.name, args, result), name: functionCall.name, round, callId: functionCall.callId, arguments: toolStepArguments(functionCall.name, functionCall.arguments) });
                return {
                    type: 'function_call_output',
                    call_id: functionCall.callId,
                    output: typeof result === 'string' ? result : JSON.stringify(result),
                };
            } catch (error) {
                this.throwIfAborted(options?.signal);
                if (error instanceof AIProgressStalledError || error instanceof AIRequestBudgetError) throw error;
                this.progress.getStore()?.record(functionCall.name, functionCall.arguments, `Error: ${error instanceof Error ? error.message : String(error)}`);
                this.debugToolCall('failed', {
                    api: 'responses',
                    name: functionCall.name,
                    callId: functionCall.callId,
                    round,
                    error: error instanceof Error ? error.message : String(error),
                });
                await this.notifyToolStep(options, {
                    phase: 'failed',
                    name: functionCall.name,
                    callId: functionCall.callId,
                    round,
                    error: error instanceof Error ? error.message : String(error),
                });
                return {
                    type: 'function_call_output',
                    call_id: functionCall.callId,
                    output: `Error: ${error instanceof Error ? error.message : String(error)}`,
                };
            }
        });
    }

    private buildRateLimitWaitInfo(
        error: unknown,
        options: ChatOptions | undefined,
        apiEndpoint: string,
        model: string
    ): RateLimitWaitInfo | null {
        const status = this.extractErrorStatus(error);
        if (status !== 429 && !this.looksLikeRateLimitMessage(error)) {
            return null;
        }

        const waitMs = this.extractRetryWaitMs(error);
        return {
            requestLabel: options?.requestLabel || 'chatgpt-request',
            apiEndpoint,
            model,
            waitMs,
            retryAt: new Date(Date.now() + waitMs).toISOString(),
            status,
            requestId: this.extractHeader(error, 'x-request-id'),
        };
    }

    private async notifyRateLimitWait(
        options: ChatOptions | undefined,
        info: RateLimitWaitInfo,
        round: number
    ): Promise<void> {
        Logger.warn(
            `[ChatGPTClient] Rate limit detected for ${info.requestLabel} `
            + `(model=${info.model || 'unknown'} endpoint=${info.apiEndpoint} wait=${Math.ceil(info.waitMs / 1000)}s`
            + ` round=${round}${info.requestId ? ` requestId=${info.requestId}` : ''}).`
        );

        if (options?.onRateLimitWait) {
            await options.onRateLimitWait(info);
        }
    }

    private extractRetryWaitMs(error: unknown): number {
        const retryAfterMs = this.extractHeader(error, 'retry-after-ms');
        if (retryAfterMs) {
            const parsedMs = Number.parseInt(retryAfterMs, 10);
            if (Number.isFinite(parsedMs) && parsedMs > 0) {
                return Math.min(parsedMs, this.rateLimitMaxWaitMs);
            }
        }

        const retryAfter = this.extractHeader(error, 'retry-after');
        if (retryAfter) {
            const seconds = Number.parseFloat(retryAfter);
            if (Number.isFinite(seconds) && seconds > 0) {
                return Math.min(Math.round(seconds * 1000), this.rateLimitMaxWaitMs);
            }

            const retryAt = Date.parse(retryAfter);
            if (Number.isFinite(retryAt) && retryAt > Date.now()) {
                return Math.min(retryAt - Date.now(), this.rateLimitMaxWaitMs);
            }
        }

        const message = error instanceof Error ? error.message : String(error ?? '');
        const match = message.match(/(?:retry after|try again in)\s+(\d+)(ms|s|sec|seconds|m|min|minutes)?/i);
        if (match) {
            const amount = Number.parseInt(match[1], 10);
            const unit = (match[2] || 's').toLowerCase();
            if (Number.isFinite(amount) && amount > 0) {
                const multiplier = unit.startsWith('m')
                    ? 60_000
                    : unit === 'ms'
                        ? 1
                        : 1_000;
                return Math.min(amount * multiplier, this.rateLimitMaxWaitMs);
            }
        }

        return Math.min(ChatGPTClient.DEFAULT_RATE_LIMIT_WAIT_MS, this.rateLimitMaxWaitMs);
    }

    private extractHeader(error: unknown, headerName: string): string | null {
        const record = error as { headers?: Headers | Record<string, unknown> | null | undefined };
        const headers = record?.headers;
        const normalizedName = headerName.toLowerCase();

        if (!headers) {
            return null;
        }

        if (headers instanceof Headers) {
            return headers.get(normalizedName);
        }

        for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() !== normalizedName) {
                continue;
            }
            return typeof value === 'string' ? value : String(value);
        }

        return null;
    }

    private extractErrorStatus(error: unknown): number | null {
        const status = (error as { status?: unknown })?.status;
        return typeof status === 'number' && Number.isFinite(status) ? status : null;
    }

    private looksLikeRateLimitMessage(error: unknown): boolean {
        const message = error instanceof Error ? error.message : String(error ?? '');
        return /rate limit|too many requests|429/i.test(message);
    }

    private isModelLimitError(error: unknown): boolean {
        const status = this.extractErrorStatus(error);
        if (status === 429 || status === 503) return true;
        const message = error instanceof Error ? error.message : String(error ?? '');
        return /rate limit|too many requests|resource exhausted|quota|capacity|overloaded|temporarily unavailable|429|503/i.test(message);
    }

    private async sleep(ms: number): Promise<void> {
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.max(0, ms));
            timer.unref?.();
        });
    }

    private groupModelEntries(models: Array<{ id?: string; created?: number; owned_by?: string; count?: number }>): AvailableModel[] {
        const grouped = new Map<string, AvailableModel>();

        for (const model of models) {
            const id = typeof model.id === 'string' ? model.id.trim() : '';
            if (!id) {
                continue;
            }

            const count = typeof model.count === 'number' && Number.isFinite(model.count) && model.count > 0 ? model.count : 1;
            const created = typeof model.created === 'number' && Number.isFinite(model.created) ? model.created : 0;
            const ownedBy = typeof model.owned_by === 'string' && model.owned_by.trim().length > 0 ? model.owned_by : 'unknown';

            const existing = grouped.get(id);
            if (existing) {
                existing.count += count;
                existing.created = Math.max(existing.created, created);
                if (existing.ownedBy === 'unknown' && ownedBy !== 'unknown') {
                    existing.ownedBy = ownedBy;
                }
                continue;
            }

            grouped.set(id, {
                id,
                count,
                created,
                ownedBy,
            });
        }

        return Array.from(grouped.values()).sort((a, b) => {
            if (b.count !== a.count) {
                return b.count - a.count;
            }

            if (b.created !== a.created) {
                return b.created - a.created;
            }

            return a.id.localeCompare(b.id);
        });
    }

    private buildRequestPayload(
        messages: OpenAIChatCompletionMessage[],
        options: ChatOptions | undefined,
        model: string,
        stream: boolean,
        tools: OpenAITool[] = [],
        toolRound = 0,
    ): OpenAIChatCompletionRequest {
        const stalled = this.progress.getStore()?.stalled;
        const forcedTool = stalled ? null : this.forcedToolForRound(options, tools, toolRound);
        // A user-forced native Gemma call does not need a separate planning pass.
        // Follow-up synthesis keeps the user's requested Thinking level.
        if (forcedTool && model === 'Gemma-4-E4B-it-QAT-Native' && options) {
            options = { ...options, reasoningEffort: 'none',
                chatTemplateKwargs: { ...options.chatTemplateKwargs, enable_thinking: false } };
        }
        const toolChoice = stalled ? 'none' as const : forcedTool
            ? { type: 'function' as const, function: { name: forcedTool } }
            : 'auto' as const;
        this.debugToolCall('request', {
            api: 'chat-completions',
            requestLabel: options?.requestLabel || 'chatgpt-request',
            model,
            stream,
            registeredTools: tools.map(tool => tool.function.name),
            toolChoice: stalled ? 'none' : tools.length > 0 ? (forcedTool || 'auto') : 'none',
        });
        return {
            model,
            messages: stalled ? [...messages, { role: 'system', content: AI_LOOP_FINALIZE_INSTRUCTION }] : messages,
            ...(stream && options?.onPrefillProgress ? { return_progress: true } : {}),
            temperature: options?.temperature ?? 1.0,
            // gemma4:12b-it-q4_K_M は reasoning も出力トークンを消費するため、
            // 小さすぎる上限では最終 content が空になる。最低 512 を確保する。
            max_tokens: model === 'gemma4:12b-it-q4_K_M'
                ? Math.max(options?.maxTokens ?? 2048, 512)
                : options?.maxTokens ?? 1024,
            top_p: options?.topP ?? 1,
            stream,
            ...(options?.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
            ...(stream && options?.includeUsage ? { stream_options: { include_usage: true } } : {}),
            ...(options?.chatTemplateKwargs ? { chat_template_kwargs: options.chatTemplateKwargs } : {}),
            ...(tools.length > 0 ? { tools, tool_choice: toolChoice } : stalled ? { tool_choice: 'none' as const } : {}),
        };
    }

    private completedToolAnswer(options: ChatOptions | undefined, calls: OpenAIToolCall[], messages: OpenAIChatCompletionMessage[]): string | undefined {
        return options?.completeAfterTools?.(calls.map(call => ({
            name: call.function.name,
            output: String(messages.findLast(message => message.role === 'tool' && message.tool_call_id === call.id)?.content ?? ''),
        })));
    }

    private async executeToolCalls(
        toolCalls: OpenAIToolCall[],
        originalMessages: OpenAIChatCompletionMessage[],
        options?: ChatOptions,
        round = 1,
    ): Promise<OpenAIChatCompletionMessage[]> {
        const assistantMessage: OpenAIChatCompletionMessage = {
            role: 'assistant',
            content: null,
            tool_calls: toolCalls,
        };

        const nextMessages = [...originalMessages, assistantMessage];
        this.debugToolCall('model-requested', {
            api: 'chat-completions',
            round,
            calls: toolCalls.map(call => ({
                callId: call.id,
                name: call.function.name,
                arguments: this.debugPreview(call.function.arguments),
            })),
        });
        return this.appendToolResults(nextMessages, toolCalls, options, round);
    }

    private async executeToolCallsFromBuffer(
        toolCallsBuffer: Map<number, ToolCallBufferItem>,
        originalMessages: OpenAIChatCompletionMessage[],
        options?: ChatOptions,
        round = 1,
    ): Promise<OpenAIChatCompletionMessage[]> {
        const toolCalls = Array.from(toolCallsBuffer.values())
            .filter(call => call.id && call.name)
            .map(call => ({
                id: call.id!,
                type: 'function' as const,
                function: {
                    name: call.name!,
                    arguments: call.arguments,
                },
            }));

        if (toolCalls.length === 0) {
            return originalMessages;
        }

        return this.executeToolCalls(toolCalls, originalMessages, options, round);
    }

    private async appendToolResults(
        messages: OpenAIChatCompletionMessage[],
        toolCalls: OpenAIToolCall[],
        options?: ChatOptions,
        round = 1,
    ): Promise<OpenAIChatCompletionMessage[]> {
        const toolResultMessages = await executeToolBatch(toolCalls, call => call.function.name, call => call.function.arguments, async toolCall => {
            const toolEntry = this.tools.get(toolCall.function.name);
            if (!toolEntry) {
                this.progress.getStore()?.record(toolCall.function.name, toolCall.function.arguments, `Error: Tool not found: ${toolCall.function.name}`);
                console.error(`Tool not found: ${toolCall.function.name}`);
                this.debugToolCall('not-found', {
                    api: 'chat-completions',
                    name: toolCall.function.name,
                    callId: toolCall.id,
                    round,
                });
                await this.notifyToolStep(options, {
                    phase: 'failed',
                    name: toolCall.function.name,
                    callId: toolCall.id,
                    round,
                    error: `Tool not found: ${toolCall.function.name}`,
                });
                return {
                    role: 'tool' as const,
                    content: `Error: Tool not found: ${toolCall.function.name}`,
                    tool_call_id: toolCall.id,
                };
            }

            const discordClient = this.toolContext?.client;
            let restorePresence: { activities: any[]; status: string } | null = null;
            let timerInterval: ReturnType<typeof setInterval> | undefined;

            try {
                this.throwIfAborted(options?.signal);
                this.debugToolCall('executing', {
                    api: 'chat-completions',
                    name: toolCall.function.name,
                    callId: toolCall.id,
                    round,
                    arguments: this.debugPreview(toolCall.function.arguments),
                });
                await this.notifyToolStep(options, { phase: 'started', name: toolCall.function.name, round, callId: toolCall.id, arguments: toolStepArguments(toolCall.function.name, toolCall.function.arguments) });
                const args = JSON.parse(toolCall.function.arguments);

                if (discordClient?.user && typeof discordClient.user.setPresence === 'function') {
                    try {
                        restorePresence = {
                            activities: discordClient.user.presence?.activities || [],
                            status: discordClient.user.presence?.status || 'online',
                        };
                    } catch {
                        restorePresence = null;
                    }

                    let seconds = 0;
                    try {
                        discordClient.user.setPresence({ activities: [{ name: `考え中... (${toolCall.function.name}: ${seconds}s)` }], status: 'idle' });
                    } catch {
                        // ignore presence errors
                    }

                    timerInterval = setInterval(() => {
                        seconds++;
                        try {
                            discordClient.user.setPresence({ activities: [{ name: `考え中... (${toolCall.function.name}: ${seconds}s)` }], status: 'idle' });
                        } catch {
                            // ignore presence errors
                        }
                    }, 1000);
                }

                const result = await this.invokeTool(toolCall.function.name, args, toolEntry.handler);
                this.throwIfAborted(options?.signal);
                const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
                this.debugToolCall('executed', {
                    api: 'chat-completions',
                    name: toolCall.function.name,
                    callId: toolCall.id,
                    round,
                    result: this.debugPreview(resultStr),
                });
                const reportedError = toolResultError(result);
                await this.notifyToolStep(options, { phase: reportedError ? 'failed' : 'completed', error: reportedError, resultSummary: toolResultSummary(toolCall.function.name, args, result), name: toolCall.function.name, round, callId: toolCall.id, arguments: toolStepArguments(toolCall.function.name, toolCall.function.arguments) });

                return {
                    role: 'tool',
                    content: resultStr,
                    tool_call_id: toolCall.id,
                } as OpenAIChatCompletionMessage;
            } catch (error) {
                this.throwIfAborted(options?.signal);
                if (error instanceof AIProgressStalledError || error instanceof AIRequestBudgetError) throw error;
                this.progress.getStore()?.record(toolCall.function.name, toolCall.function.arguments, `Error: ${error instanceof Error ? error.message : String(error)}`);
                console.error(`Error executing tool ${toolCall.function.name}:`, error);
                this.debugToolCall('failed', {
                    api: 'chat-completions',
                    name: toolCall.function.name,
                    callId: toolCall.id,
                    round,
                    error: error instanceof Error ? error.message : String(error),
                });
                await this.notifyToolStep(options, {
                    phase: 'failed',
                    name: toolCall.function.name,
                    callId: toolCall.id,
                    round,
                    error: error instanceof Error ? error.message : String(error),
                });
                return {
                    role: 'tool',
                    content: `Error: ${error instanceof Error ? error.message : String(error)}`,
                    tool_call_id: toolCall.id,
                } as OpenAIChatCompletionMessage;
            } finally {
                try {
                    if (timerInterval) {
                        clearInterval(timerInterval);
                    }

                    if (discordClient?.user && typeof discordClient.user.setPresence === 'function') {
                        if (restorePresence) {
                            try {
                                discordClient.user.setPresence({ activities: restorePresence.activities, status: restorePresence.status });
                            } catch {
                                // ignore presence restore errors
                            }
                        } else {
                            try {
                                discordClient.user.setPresence({ activities: [], status: 'online' });
                            } catch {
                                // ignore presence restore errors
                            }
                        }
                    }
                } catch {
                    // ignore restore errors
                }
            }
        });

        return [...messages, ...toolResultMessages];
    }

    private async notifyToolStep(options: ChatOptions | undefined, step: ToolExecutionStep): Promise<void> {
        try {
            await options?.onToolStep?.(options.discordAnswer ? {
                name: this.tools.has(step.name) ? step.name : 'tool',
                round: step.round, phase: step.phase, callId: step.callId,
            } : step);
        } catch (error) {
            Logger.debug('[ChatGPTClient] onToolStep callback failed:', error);
        }
    }

    private throwIfAborted(signal?: AbortSignal): void {
        if (!signal?.aborted) return;
        const reason = signal.reason;
        if (reason instanceof Error) throw reason;
        throw new DOMException(typeof reason === 'string' ? reason : 'The operation was aborted.', 'AbortError');
    }

    private debugToolCall(event: string, details: Record<string, unknown>): void {
        if (this.suppressContentDiagnostics || String(config.DEBUG).toLowerCase() !== 'true') return;
        Logger.info(`[DEBUG][ChatGPTClient][ToolCall][${event}]`, details);
    }

    private debugPreview(value: unknown, maxLength = 1_000): string {
        if (this.suppressContentDiagnostics) return '';
        let serialized: string;
        try {
            serialized = typeof value === 'string' ? value : JSON.stringify(value);
        } catch {
            serialized = String(value);
        }

        const masked = serialized
            .replace(/("?(?:api[_-]?key|token|authorization|password|secret)"?\s*[:=]\s*")([^"]+)(")/gi, '$1***$3')
            .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer ***');
        return masked.length > maxLength ? `${masked.slice(0, maxLength)}…` : masked;
    }
}
