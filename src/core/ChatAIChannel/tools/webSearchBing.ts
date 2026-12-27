import { citationUrl, type SearchEvidence } from '../../ai/DiscordAnswer.js';
import type { OpenAITool, ToolHandler } from '../../../types/openai.js';
import type { ChatAIToolRegistrar } from './types.js';
import { config } from '../../../config.js';

export const webSearchDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'web_search',
        description: '複数検索元から最新情報・事実確認を行い、上位ページ本文をMarkdownで取得する。URLが既知の単一ページは fetch_url、YouTube動画は youtube_details を使う。空結果や障害時は同じクエリを繰り返さず未確認と明示すること。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '検索語句' },
                count: { type: 'number', description: '返す統合結果数。既定は10、1～20。' },
                country: { type: 'string', description: '2文字の国コード。例: JP' },
                language: { type: 'string', description: 'BCP 47形式の言語。例: ja-JP' },
                engines: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '使用する検索元。省略時は有効な全検索元を使用。',
                },
                offset: { type: 'number', description: '各検索元で読み飛ばす件数。0～100。' },
                safe_search: { type: 'boolean', description: 'セーフサーチ。既定はtrue。' },
            },
            required: ['query'],
        },
    },
};

interface WebSearchResult {
    rank: number;
    title: string;
    url: string;
    snippet: string;
    engine: string;
    display_url?: string | null;
    published_at?: string | null;
    sources?: string[];
}

interface WebSearchResponse {
    query: string;
    count: number;
    engines: string[];
    results: WebSearchResult[];
    errors: Array<{ engine: string; message: string }>;
    warnings?: string[];
    searched_at?: string;
    markdown?: string;
}

export async function fetchStructuredWebSearch(args:Parameters<ToolHandler>[0]):Promise<WebSearchResponse|string> {
    const query = String(args?.query ?? '').trim();
    if (!query) return '検索語句が空です。';

    const count = Math.min(Math.max(Math.trunc(Number(args?.count ?? 10)) || 10, 1), 20);
    const offset = Math.min(Math.max(Math.trunc(Number(args?.offset ?? 0)) || 0, 0), 100);
    if(!config.pexAi.webSearchEndpoint) return 'SEARCH_UNAVAILABLE: 検索サービスが未設定です。';
    const endpoint = `${config.pexAi.webSearchEndpoint.replace(/\/$/, '')}/web/search`;
    const body = {
        query,
        count,
        offset,
        safe_search: args?.safe_search !== false,
        read_pages: args?.read_pages !== false,
        ...(args?.read_pages === false ? {} : { page_count: 3 }),
        ...(typeof args?.country === 'string' && args.country.trim() ? { country: args.country.trim() } : {}),
        ...(typeof args?.language === 'string' && args.language.trim() ? { language: args.language.trim() } : {}),
        ...(Array.isArray(args?.engines)
            ? { engines: args.engines.filter((engine: unknown): engine is string => typeof engine === 'string' && engine.trim().length > 0) }
            : {}),
    };

    try {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(config.pexAi.apiKey ? { authorization: `Bearer ${config.pexAi.apiKey}` } : {}),
            },
            body: JSON.stringify(body),
            // Provider queries + one bounded rewrite + Chrome rendering.
            signal: AbortSignal.timeout(45_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            return `SEARCH_ERROR: PEX検索API HTTP ${response.status}`;
        }
        const data = await response.json() as WebSearchResponse;
        if (!Array.isArray(data.results)) return 'SEARCH_ERROR: 検索APIの応答形式が不正です。結果0件とは区別してください。';
        return data;
    } catch (error) {
        return `SEARCH_ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
}

export const webSearchHandler: ToolHandler = async (args) => {
    const data=await fetchStructuredWebSearch(args);
    if(typeof data==='string')return data;
        const results = data.results;
        if (results.length === 0) {
            const unavailable = Array.isArray(data.errors) && data.errors.length > 0;
            const detail = unavailable ? data.errors.map(error => `${error.engine}: ${error.message}`).join(' / ').slice(0, 700) : '';
            return `${unavailable ? 'SEARCH_UNAVAILABLE' : 'SEARCH_EMPTY'}: ${unavailable ? '検索元の障害を伴い、情報を取得できませんでした' : '今回の検索では一致する結果を取得できませんでした'}: ${data.query}${detail ? `\n${detail}` : ''}\n情報が存在しない証拠ではありません。同じ検索や言い換えを無限に繰り返さず、確認できなければ未確認と伝えて回答を終えてください。`;
        }

        // Preserve the endpoint's structured source/snippet/body distinctions.
        if (typeof data.markdown === 'string' && data.markdown.trim()) {
            const markdown = data.markdown.trim();
            if (markdown.length <= 8_000) return markdown;
            const refs = results.slice(0, 6).map(row => `- [${row.title}](${row.url})`).join('\n');
            return `検索元（本文と検索スニペットを区別してください）:\n${refs}\n\n${markdown.slice(0, 7_000)}\n\n[検索応答は文字数上限で省略]`;
        }
        // Older endpoints still produce explicit, readable Markdown.
        const output = results.map(entry =>
            `## ${entry.rank}. [${entry.title}](${entry.url})\n\n- 検索元: ${entry.sources?.join(', ') || entry.engine}`
            + (entry.published_at ? `\n- 検索元の公開日: ${entry.published_at}` : '')
            + `\n\n### 検索スニペット\n${entry.snippet}\n\n本文取得: 未実施。スニペットのみです。`,
        );
        if (Array.isArray(data.errors) && data.errors.length > 0) {
            output.push('', `一部検索元のエラー: ${data.errors.map(error => `${error.engine}: ${error.message}`).join(' / ')}`);
        }
        if (Array.isArray(data.warnings) && data.warnings.length > 0) {
            output.push(`検索時の注意: ${data.warnings.join(' / ').slice(0, 1200)}`);
        }
        if (data.searched_at) output.push(`検索日時: ${data.searched_at}`);
        return output.join('\n');

};

/** Publishable references come from structured rows, never links embedded in snippets or pages. */
export const webSearchEvidenceHandler: ToolHandler = async args => {
    const data = await fetchStructuredWebSearch(args);
    if (typeof data === 'string') return data;
    const results: SearchEvidence['results'] = [];
    const seen = new Set<string>();
    for (const row of data.results) {
        const url = citationUrl(row?.url);
        if (!url || seen.has(url) || typeof row.title !== 'string') continue;
        seen.add(url);
        results.push({ url, title: row.title.slice(0, 160),
            snippet: typeof row.snippet === 'string' ? row.snippet.slice(0, 650) : '' });
    }
    if (!results.length) return data.errors?.length ? 'SEARCH_UNAVAILABLE: 検索元が応答しませんでした。'
        : 'SEARCH_EMPTY: 一致する検索結果がありませんでした。';
    return { kind: 'web_search_evidence', results,
        ...(typeof data.markdown === 'string' ? { retrieved_pages: data.markdown.slice(0, 6000) } : {}) } satisfies SearchEvidence;
};

export const registerWebSearchTool: ChatAIToolRegistrar = (manager) => {
    manager.registerTool(webSearchDefinition, webSearchEvidenceHandler);
};
