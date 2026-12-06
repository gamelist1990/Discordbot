import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import { config } from '../../../../config.js';

export const searchMangaDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'search_manga',
        description: 'ユーザーの好み（ジャンル・雰囲気・テーマ）に合う漫画を検索し、タイトル・あらすじ・スコア・話数と、作品ページおよびPiccoma検索リンクを返します。漫画のおすすめを求められたときや「Xに似た漫画」を探すときに使います。queryは作品名・キーワード（タイトル）検索専用です。恋愛もの・泣ける・学園ものなどの雰囲気・テーマ・好みはqueryではなくgenres/tagsに、AniListの語彙（英語）で入れてください。query・genres・tagsのうち少なくとも1つを指定してください。既定ではライトノベル（小説）を除外します。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '作品名・キーワードによるタイトル検索。日本語可。雰囲気・テーマ・好みの説明文はここに入れず、genres/tagsへ。' },
                genres: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '含めたいジャンル（AniListのジャンル名・英語）。例: Romance, Drama, Comedy, Fantasy',
                },
                tags: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '含めたいタグ（AniListのタグ語彙・英語）。雰囲気・テーマ・好みはここへ。例: School, Tragedy, Time Skip, Female Protagonist',
                },
                exclude_genres: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '除外したいジャンル。例: Horror',
                },
                status: { type: 'string', enum: ['FINISHED', 'RELEASING'], description: '連載状態。完結はFINISHED、連載中はRELEASING。' },
                min_score: { type: 'number', description: '最低スコア（AniList基準 0〜100）。' },
                sort: { type: 'string', enum: ['score', 'popularity', 'newest'], description: '並び順。score=評価、popularity=人気、newest=新着。' },
                limit: { type: 'number', description: '返す件数。1〜10、既定は5。' },
                include_novels: { type: 'boolean', description: 'ライトノベル（小説）も結果に含める。既定はfalse（漫画のみ）。' },
            },
        },
    },
};

interface MangaSearchResult {
    title?: string | null;
    title_japanese?: string | null;
    synopsis?: string | null;
    genres?: string[] | null;
    tags?: string[] | null;
    score?: number | null;
    chapters?: number | null;
    volumes?: number | null;
    status?: string | null;
    format?: string | null;
    year?: number | null;
    cover_image?: string | null;
    url?: string | null;
    piccoma_url?: string | null;
    source?: string | null;
}

interface MangaSearchResponse {
    results?: MangaSearchResult[];
    errors?: Array<{ source?: string; message?: string }>;
}

function cleanList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return Array.from(new Set(value
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(Boolean)));
}

function oneLine(value: unknown, max = 500): string {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function numberValue(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatResult(entry: MangaSearchResult, index: number): string[] {
    const title = oneLine(entry.title, 200) || 'タイトル不明';
    const japanese = oneLine(entry.title_japanese, 200);
    const heading = `${index + 1}. ${title}${japanese && japanese !== title ? `（${japanese}）` : ''}`;
    const lines = [heading];

    const score = numberValue(entry.score);
    const chapters = numberValue(entry.chapters);
    const volumes = numberValue(entry.volumes);
    const year = numberValue(entry.year);
    const status = oneLine(entry.status, 40);
    const format = oneLine(entry.format, 40);
    const details = [
        score !== undefined ? `スコア: ${score}` : '',
        status ? `状態: ${status}` : '',
        format ? `形式: ${format}` : '',
        chapters !== undefined ? `話数: ${chapters}` : '',
        volumes !== undefined ? `巻数: ${volumes}` : '',
        year !== undefined ? `発表年: ${year}` : '',
    ].filter(Boolean);
    if (details.length) lines.push(`   ${details.join(' / ')}`);

    const genres = cleanList(entry.genres);
    if (genres.length) lines.push(`   ジャンル: ${genres.join(', ')}`);
    const tags = cleanList(entry.tags);
    if (tags.length) lines.push(`   タグ: ${tags.join(', ')}`);
    const synopsis = oneLine(entry.synopsis);
    if (synopsis) lines.push(`   あらすじ: ${synopsis}`);
    const url = oneLine(entry.url, 500);
    if (url) lines.push(`   URL: ${url}`);
    const piccoma = oneLine(entry.piccoma_url, 500);
    if (piccoma) lines.push(`   Piccoma: ${piccoma}`);
    const source = oneLine(entry.source, 40);
    if (source) lines.push(`   情報元: ${source}`);
    return lines;
}

function formatErrors(errors: Array<{ source?: string; message?: string }>): string {
    return errors
        .map(error => [oneLine(error.source, 60), oneLine(error.message, 300)].filter(Boolean).join(': '))
        .filter(Boolean)
        .join(' / ')
        .slice(0, 700);
}

export const searchMangaHandler: ToolHandler = async (args) => {
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    const genres = cleanList(args?.genres);
    const tags = cleanList(args?.tags);
    if (!query && genres.length === 0 && tags.length === 0) {
        return 'MANGA_SEARCH_ERROR: query・genres・tags のうち少なくとも1つを指定してください。';
    }

    const excludeGenres = cleanList(args?.exclude_genres);
    const rawStatus = typeof args?.status === 'string' ? args.status.trim().toUpperCase() : '';
    const status = rawStatus === 'FINISHED' || rawStatus === 'RELEASING' ? rawStatus : undefined;
    const rawSort = typeof args?.sort === 'string' ? args.sort.trim().toLowerCase() : '';
    const sort = rawSort === 'score' || rawSort === 'popularity' || rawSort === 'newest' ? rawSort : undefined;
    const rawMinScore = Number(args?.min_score);
    const minScore = args?.min_score !== undefined && args?.min_score !== null && Number.isFinite(rawMinScore)
        ? Math.min(Math.max(rawMinScore, 0), 100)
        : undefined;
    const rawLimit = Number(args?.limit);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 10) : 5;
    const includeNovels = typeof args?.include_novels === 'boolean' ? args.include_novels : undefined;

    const endpointBase = config.pexAi.webSearchEndpoint || config.pexAi.endpoint;
    const endpoint = `${endpointBase.replace(/\/$/, '')}/manga/search`;
    const body = {
        ...(query ? { query } : {}),
        ...(genres.length ? { genres } : {}),
        ...(tags.length ? { tags } : {}),
        ...(excludeGenres.length ? { exclude_genres: excludeGenres } : {}),
        ...(status ? { status } : {}),
        ...(minScore !== undefined ? { min_score: minScore } : {}),
        ...(sort ? { sort } : {}),
        ...(includeNovels !== undefined ? { include_novels: includeNovels } : {}),
        limit,
    };

    try {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(config.pexAi.apiKey ? { authorization: `Bearer ${config.pexAi.apiKey}` } : {}),
            },
            body: JSON.stringify(body),
            // Both upstream sources (AniList + Jikan) are queried by the endpoint.
            signal: AbortSignal.timeout(45_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            return `MANGA_SEARCH_ERROR: 漫画検索API HTTP ${response.status}`;
        }
        const data = await response.json() as MangaSearchResponse;
        if (!Array.isArray(data.results)) {
            return 'MANGA_SEARCH_ERROR: 漫画検索APIの応答形式が不正です。結果0件とは区別してください。';
        }
        const errors = Array.isArray(data.errors) ? data.errors : [];
        const results = data.results;
        if (results.length === 0) {
            const detail = formatErrors(errors);
            return `MANGA_SEARCH_EMPTY: 条件に合う漫画が見つかりませんでした${detail ? `（検索元の障害: ${detail}）` : ''}。条件を広げるか、別のジャンル・タグ・語句で試してください。`;
        }

        const lines = [`漫画の検索結果 ${results.length}件:`];
        results.forEach((entry, index) => {
            lines.push('', ...formatResult(entry, index));
        });
        const detail = formatErrors(errors);
        if (detail) lines.push('', `一部検索元のエラー: ${detail}`);
        return lines.join('\n');
    } catch (error) {
        return `MANGA_SEARCH_ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
};
