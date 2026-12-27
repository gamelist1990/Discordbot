// src/core/ai/OpenAIChatManager.ts
import {
    AvailableModel,
    ChatGPTClient,
    ChatGPTClientOptions,
    ChatOptions,
    ResponseApiStreamDelta,
    chatUsageOf,
} from './ChatGPTClient.js';
import { config } from '../../config.js';
import { OpenAIChatCompletionMessage, OpenAIChatCompletionResponse } from '../../types/openai.js';
import { dotStatusStats, promptTimingOf, type DotGenerationContext } from '../status/DotStatusStats.js';

export const PEX_AI_ENDPOINT = config.pexAi.endpoint;
export const PEX_AI_MODEL = config.pexAi.model;
export const PEX_AI_FALLBACK_MODEL = config.pexAi.fallbackModel;

export interface GenerateTextOptions extends Omit<ChatOptions, 'stream'> {
    /** 指定時だけ dot ステータス統計へ生成開始/完了を報告する。 */
    statusContext?: DotGenerationContext;
}

export class OpenAIChatManager extends ChatGPTClient {
    constructor(options: ChatGPTClientOptions = {}) {
        super({
            apiEndpoint: config.pexAi.endpoint,
            apiKey: config.pexAi.apiKey || undefined,
            defaultModel: config.pexAi.model,
            proxyEndpoints: [],
            ...options,
        });
    }

    /** Chat Completions の通常応答から本文だけを返す簡易 API。 */
    public async generateText(
        messages: OpenAIChatCompletionMessage[],
        options?: GenerateTextOptions
    ): Promise<string> {
        const handle = this.statusHandleFor(options);
        let response: OpenAIChatCompletionResponse | null = null;
        let completed = false;
        try {
            response = await this.sendMessage(messages, this.withPexModelFallback(options));
            const content = response.choices[0]?.message?.content;
            completed = true;
            return typeof content === 'string' ? content : '';
        } finally {
            if (handle) {
                const usage = completed && response ? chatUsageOf(response) : undefined;
                try {
                    handle.finish({
                        ...usage,
                        prefillTokensPerSecond: promptTimingOf(response?.timings)?.tokensPerSecond,
                        model: typeof response?.model === 'string' ? response.model : options?.statusContext?.model ?? null,
                    }, Date.now(), completed);
                } catch { /* ステータス計測で生成結果を壊さない */ }
            }
        }
    }

    /** SSE のチャンク形式を隠し、追加テキストだけをコールバックへ渡す簡易 API。 */
    public async streamText(
        messages: OpenAIChatCompletionMessage[],
        onText: (text: string) => void,
        options?: GenerateTextOptions
    ): Promise<void> {
        await this.streamMessage(messages, (chunk) => {
            const content = chunk.choices[0]?.delta?.content;
            if (content) {
                onText(content);
            }
        }, this.withPexModelFallback(options));
    }

    /** Responses API のストリームを使い、通常出力と API レベルの thinking/reasoning を分けて返す。 */
    public async streamResponseText(
        messages: OpenAIChatCompletionMessage[],
        onDelta: (delta: ResponseApiStreamDelta) => void,
        options?: GenerateTextOptions
    ): Promise<void> {
        const handle = this.statusHandleFor(options);
        let completed = false;
        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        let generatedSeconds: number | undefined;
        let predictedPerSecond: number | undefined;
        let verifiedModel: string | null = null;
        const baseOptions = this.withPexModelFallback(options?.discordAnswer ? {
            statefulResponses: config.pexAi.statefulResponses,
            responseJsonFormat: config.pexAi.responseJsonFormat,
            ...options,
        } : options);
        const streamOptions: GenerateTextOptions = {
            ...baseOptions,
            onResponseModel: identity => {
                verifiedModel = identity.state === 'verified' || identity.state === 'alias' ? identity.reported : null;
                baseOptions.onResponseModel?.(identity);
            },
            ...(handle ? { onPrefillProgress: info => {
                try { handle.notePrefill(info); } catch { /* 計測失敗は生成へ影響させない */ }
                baseOptions.onPrefillProgress?.(info);
            } } : {}),
        };
        try {
            await this.streamResponse(messages, (delta) => {
                if (delta.type === 'usage') {
                    inputTokens = delta.inputTokens ?? inputTokens;
                    outputTokens = delta.outputTokens ?? outputTokens;
                    generatedSeconds = delta.generatedSeconds ?? generatedSeconds;
                    predictedPerSecond = delta.predictedPerSecond ?? predictedPerSecond;
                } else if (delta.text) {
                    try { handle?.noteStreamChunk(); } catch { /* 同上 */ }
                }
                onDelta(delta);
            }, streamOptions);
            completed = true;
        } finally {
            if (handle) {
                try {
                    handle.finish({
                        inputTokens,
                        outputTokens,
                        generatedSeconds,
                        decodeTokensPerSecond: predictedPerSecond,
                        model: verifiedModel,
                    }, Date.now(), completed);
                } catch { /* 同上 */ }
            }
        }
    }

    /** dot ステータスへ報告する生成かどうか。明示指定がなければスタッフAIの目的だけ拾う。 */
    private statusHandleFor(options?: GenerateTextOptions) {
        try {
            if (options?.statusContext) {
                return dotStatusStats.beginGeneration({...options.statusContext, model: null});
            }
            const purpose = options?.usageContext?.purpose;
            if (purpose !== 'staff-ai' && purpose !== 'staff-ai-scheduled') return null;
            return dotStatusStats.beginGeneration({
                kind: 'staff',
                guildId: options?.usageContext?.guildId ?? null,
                model: null,
            });
        } catch {
            return null;
        }
    }

    private withPexModelFallback(options?: GenerateTextOptions): GenerateTextOptions {
        options = { modelAliases: config.pexAi.modelAliases, ...options };
        const requestedModels = Array.isArray(options?.model)
            ? options.model
            : options?.model
                ? [options.model]
                : [config.pexAi.model];
        const primaryRequested = requestedModels.length === 1
            && String(requestedModels[0]) === config.pexAi.model;

        // strictModelは「指定モデル以外を呼ばない」という呼び出し側の明示指定。
        // ここでfallbackModelを配列へ追加すると、ChatGPTClient側では両方が
        // 明示候補になり、Gemini失敗時に意図せずGemmaへ進んでしまう。
        if (options?.strictModel || !primaryRequested || !config.pexAi.fallbackModel) {
            return { ...options };
        }

        return {
            ...options,
            model: Array.from(new Set([
                config.pexAi.model,
                config.pexAi.fallbackModel,
            ])),
            fallbackOnLimitOnly: true,
        };
    }

    /** GET /v1/models 相当のモデルカタログを返す。 */
    public async listModels(forceRefresh = false): Promise<AvailableModel[]> {
        return this.getAvailableModelCatalog({ forceRefresh });
    }

    /** GET /v1/models/{model} 相当として、指定 ID のモデル情報を返す。 */
    public async getModel(model: string, forceRefresh = false): Promise<AvailableModel | null> {
        const models = await this.listModels(forceRefresh);
        return models.find((entry) => entry.id === model) ?? null;
    }
}
