import { config } from '../../../config.js';
import { recordAIUsage } from '../../ai/AIUsageMetrics.js';
import type { OpenAITool, ToolHandler } from '../../../types/openai.js';
import type { ChatAIToolRegistrar } from './types.js';

type VisionToolContext = {
    guildId?: string;
    images?: Array<{
        index: number;
        author: string;
        dataUrl: string;
    }>;
};

const visionDescribeDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'vision_describe_image',
        description: '直近のユーザー添付画像の内容を画像解析モデルで読み取る。画像の詳細確認が必要なときだけ使う。',
        parameters: {
            type: 'object',
            properties: {
                imageIndex: { type: 'number', description: '解析する画像番号。1から始まります。' },
                prompt: { type: 'string', description: '画像について知りたい内容。未指定なら短く説明します。' },
            },
            required: ['imageIndex'],
        },
    },
};

const visionDescribeHandler: ToolHandler = async (args, context?: VisionToolContext) => {
    const imageIndex = Math.max(1, Math.floor(Number(args?.imageIndex ?? 1)));
    const prompt = String(args?.prompt ?? 'この画像を日本語で簡潔に説明してください。').trim() || 'この画像を日本語で簡潔に説明してください。';
    const image = context?.images?.find(entry => entry.index === imageIndex);

    if (!image) {
        return `画像 ${imageIndex} が見つかりません。直近の添付画像番号を確認してください。`;
    }

    try {
        const response = await fetch(`${config.pexAi.endpoint.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(config.pexAi.apiKey ? { authorization: `Bearer ${config.pexAi.apiKey}` } : {}),
            },
            body: JSON.stringify({
                model: config.pexAi.visionModel || config.pexAi.model,
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: prompt },
                            { type: 'image_url', image_url: { url: image.dataUrl, detail: 'auto' } },
                        ],
                    },
                ],
                temperature: 1.0,
                // Leave room for reasoning plus a final user-visible answer.
                max_tokens: 1200,
                chat_template_kwargs: { enable_thinking: true },
            }),
        });

        if (!response.ok) {
            return `VISION_ERROR: HTTP ${response.status} ${await response.text().catch(() => '')}`.slice(0, 1200);
        }

        const data = await response.json() as any;
        void recordAIUsage({
            purpose: 'vision', model: config.pexAi.visionModel || config.pexAi.model, guildId: context?.guildId,
            inputTokens: data?.usage?.prompt_tokens, outputTokens: data?.usage?.completion_tokens,
            cachedTokens: data?.usage?.prompt_tokens_details?.cached_tokens ?? null,
            generatedSeconds: data?.timings?.predicted_ms ? data.timings.predicted_ms / 1000 : undefined,
        }).catch(() => undefined);
        const choice = data?.choices?.[0];
        const text = choice?.message?.content;
        if ((!text || !String(text).trim()) && choice?.finish_reason === 'length') {
            return 'VISION_ERROR: 思考が出力上限に達し、最終回答を生成できませんでした。';
        }
        return typeof text === 'string' && text.trim()
            ? text.trim()
            : 'VISION_ERROR: 画像解析APIから有効な応答がありませんでした。';
    } catch (error) {
        return `VISION_ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
};

export const registerVisionDescribeTool: ChatAIToolRegistrar = (manager) => {
    manager.registerTool(visionDescribeDefinition, visionDescribeHandler);
};
