import type { OpenAITool } from '../../../types/openai.js';
import type { ChatAIToolRegistrar } from './types.js';
import { fetchPublicPage } from '../../ai/PublicPageReader.js';

const fetchUrlDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'fetch_url',
        description: '指定された公開 http(s) URL の本文をMarkdownで取得する（通常は readable、JS描画が必須な場合のみ browser）。URLは発言や検索結果にある正確な値のみ使い、推測で生成しないこと。',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: '取得するHTTP/HTTPS URL' },
                mode: { type: 'string', enum: ['readable', 'raw', 'browser'], description: 'readableはNode fetchのHTML本文、rawはソース、browserは任意のChrome描画。' },
            },
            required: ['url'],
        },
    },
};

export const registerFetchUrlTool: ChatAIToolRegistrar = manager => {
    manager.registerTool(fetchUrlDefinition, fetchPublicPage);
};
