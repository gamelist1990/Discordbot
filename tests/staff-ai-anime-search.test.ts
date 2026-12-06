import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { searchAnimeDefinition, searchAnimeHandler } from '../src/commands/staff/subcommands/ai-tools/animeSearch.ts';
import { registerStaffAITools } from '../src/commands/staff/subcommands/ai-tools/catalog.ts';
import { selectStaffToolNames } from '../src/commands/staff/subcommands/StaffAIToolRouting.ts';
import { describeStaffTool } from '../src/commands/staff/subcommands/StaffAIToolFormatting.ts';
import { toolResultSummary } from '../src/core/ai/ToolResultSummary.ts';
import { toolResultError, toolStepArguments } from '../src/core/ai/ToolResultStatus.ts';
import { isReadOnlyTool } from '../src/core/ai/ToolCallBatch.ts';

function useEndpoint(): () => void {
    const previousEndpoint = config.pexAi.webSearchEndpoint;
    const previousKey = config.pexAi.apiKey;
    config.pexAi.webSearchEndpoint = 'http://anime.test/v1';
    config.pexAi.apiKey = 'test-key';
    return () => {
        config.pexAi.webSearchEndpoint = previousEndpoint;
        config.pexAi.apiKey = previousKey;
    };
}

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => handler(String(input), init ?? {})) as typeof fetch;
    return () => { globalThis.fetch = original; };
}

const sample = {
    title: 'Sousou no Frieren',
    title_japanese: '葬送のフリーレン',
    synopsis: 'The adventure is over but life goes on for an elf mage.',
    genres: ['Adventure', 'Drama', 'Fantasy'],
    tags: ['Travel', 'Magic'],
    score: 90,
    episodes: 28,
    duration_minutes: 24,
    format: 'TV',
    season: 'FALL',
    year: 2023,
    studio: 'MADHOUSE',
    cover_image: 'https://example.test/cover.jpg',
    url: 'https://anilist.co/anime/154587',
    streaming: [
        { site: 'Crunchyroll', url: 'https://www.crunchyroll.com/series/GG5H5XQX4' },
        { site: 'Netflix', url: 'https://www.netflix.com/title/81726714' },
    ],
    source: 'anilist',
};

test('search_anime builds the EndPoint request from tool args and mirrors web_search auth/timeout', async () => {
    const restoreConfig = useEndpoint();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const restoreFetch = stubFetch((url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ results: [sample], errors: [] }), { status: 200 });
    });
    try {
        const output = String(await searchAnimeHandler({
            query: '  emotional school drama  ',
            genres: ['Drama', ' Drama ', '', 42],
            tags: ['School'],
            exclude_genres: ['Horror'],
            status: 'not_yet_released',
            format: 'movie',
            min_score: 140,
            sort: 'Newest',
            limit: 50,
        }));
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, 'http://anime.test/v1/anime/search');
        assert.equal(calls[0].init.method, 'POST');
        assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer test-key');
        assert.equal((calls[0].init.headers as Record<string, string>)['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
            query: 'emotional school drama',
            genres: ['Drama'],
            tags: ['School'],
            exclude_genres: ['Horror'],
            status: 'NOT_YET_RELEASED',
            format: 'MOVIE',
            min_score: 100,
            sort: 'newest',
            limit: 10,
        });
        assert.match(output, /アニメの検索結果 1件/);
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_anime only sends the supplied filters and clamps the default limit', async () => {
    const restoreConfig = useEndpoint();
    let body: any;
    const restoreFetch = stubFetch((_url, init) => {
        body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: [sample], errors: [] }), { status: 200 });
    });
    try {
        await searchAnimeHandler({ query: 'Frieren' });
        assert.deepEqual(body, { query: 'Frieren', limit: 5 });
        await searchAnimeHandler({ genres: ['Drama'], limit: 0 });
        assert.deepEqual(body, { genres: ['Drama'], limit: 1 });
        // Invalid enum values are dropped instead of being forwarded.
        await searchAnimeHandler({ genres: ['Drama'], status: 'HIATUS', format: 'ONA', sort: 'rating' });
        assert.deepEqual(body, { genres: ['Drama'], limit: 5 });
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_anime formats numbered results with metadata, streaming and links', async () => {
    const restoreConfig = useEndpoint();
    const restoreFetch = stubFetch(() => new Response(JSON.stringify({
        results: [
            sample,
            {
                title: 'Untitled Work', title_japanese: null, synopsis: null,
                genres: null, tags: null, score: null, episodes: null, duration_minutes: null,
                format: null, season: null, year: null, studio: null, cover_image: null,
                url: 'https://myanimelist.net/anime/2', streaming: null,
                source: 'jikan',
            },
        ],
        errors: [{ source: 'jikan', message: 'rate limited' }],
    }), { status: 200 }));
    try {
        const output = String(await searchAnimeHandler({ query: 'frieren' }));
        assert.match(output, /^アニメの検索結果 2件:/);
        assert.match(output, /1\. Sousou no Frieren（葬送のフリーレン）/);
        assert.match(output, /スコア: 90 \/ 形式: TV \/ 話数: 28 \/ 尺: 24分 \/ 季節: FALL \/ 発表年: 2023 \/ スタジオ: MADHOUSE/);
        assert.match(output, /ジャンル: Adventure, Drama, Fantasy/);
        assert.match(output, /タグ: Travel, Magic/);
        assert.match(output, /あらすじ: The adventure is over/);
        assert.match(output, /URL: https:\/\/anilist\.co\/anime\/154587/);
        assert.match(output, /配信: Crunchyroll \(https:\/\/www\.crunchyroll\.com\/series\/GG5H5XQX4\) \/ Netflix/);
        assert.match(output, /2\. Untitled Work/);
        assert.match(output, /URL: https:\/\/myanimelist\.net\/anime\/2/);
        assert.match(output, /一部検索元のエラー: jikan: rate limited/);
        assert.doesNotMatch(output, /\bundefined\b|: null/);
        assert.equal(toolResultSummary('search_anime', {}, output), 'アニメ 2件：Sousou no Frieren（葬送のフリーレン） / Untitled Work');
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_anime returns a clear no-results message, including source failures', async () => {
    const restoreConfig = useEndpoint();
    const restoreFetch = stubFetch(() => new Response(JSON.stringify({ results: [], errors: [] }), { status: 200 }));
    try {
        const empty = String(await searchAnimeHandler({ tags: ['Tragedy'] }));
        assert.match(empty, /^ANIME_SEARCH_EMPTY: 条件に合うアニメが見つかりませんでした/);
        assert.equal(toolResultSummary('search_anime', {}, empty), 'アニメ 0件');
    } finally {
        restoreFetch();
        restoreConfig();
    }

    const restoreConfig2 = useEndpoint();
    const restoreFetch2 = stubFetch(() => new Response(JSON.stringify({
        results: [],
        errors: [{ source: 'jikan', message: 'timeout' }],
    }), { status: 200 }));
    try {
        const failed = String(await searchAnimeHandler({ query: 'nonexistent' }));
        assert.match(failed, /^ANIME_SEARCH_EMPTY: .*検索元の障害: jikan: timeout/);
    } finally {
        restoreFetch2();
        restoreConfig2();
    }
});

test('search_anime returns tool errors for HTTP, network and malformed responses', async () => {
    const restoreConfig = useEndpoint();
    const restoreFetch = stubFetch(() => new Response('upstream failed', { status: 502 }));
    try {
        const http = String(await searchAnimeHandler({ query: 'frieren' }));
        assert.equal(http, 'ANIME_SEARCH_ERROR: アニメ検索API HTTP 502');
        assert.match(toolResultError(http) ?? '', /^ANIME_SEARCH_ERROR/);
    } finally {
        restoreFetch();
        restoreConfig();
    }

    const restoreConfig2 = useEndpoint();
    const restoreFetch2 = stubFetch(() => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    try {
        const malformed = String(await searchAnimeHandler({ query: 'frieren' }));
        assert.match(malformed, /^ANIME_SEARCH_ERROR: アニメ検索APIの応答形式が不正です/);
    } finally {
        restoreFetch2();
        restoreConfig2();
    }

    const restoreConfig3 = useEndpoint();
    const restoreFetch3 = stubFetch(() => { throw new Error('offline'); });
    try {
        const network = String(await searchAnimeHandler({ query: 'frieren' }));
        assert.equal(network, 'ANIME_SEARCH_ERROR: offline');
    } finally {
        restoreFetch3();
        restoreConfig3();
    }
});

test('search_anime requires at least one of query, genres or tags without calling the API', async () => {
    const restoreConfig = useEndpoint();
    let called = false;
    const restoreFetch = stubFetch(() => { called = true; return new Response('{}'); });
    try {
        for (const args of [{}, { query: '   ', genres: [], tags: ['  '] }]) {
            const output = String(await searchAnimeHandler(args));
            assert.match(output, /^ANIME_SEARCH_ERROR: query・genres・tags/);
        }
        assert.equal(called, false);
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_anime is registered in the Staff AI catalog with an all-optional schema', () => {
    const registered: Array<{ name: string; definition: any }> = [];
    const names = registerStaffAITools({ registerTool: (definition: any) => { registered.push({ name: definition.function.name, definition }); } } as any);
    assert.ok(names.has('search_anime'));
    const entry = registered.find(tool => tool.name === 'search_anime');
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry!.definition.function.parameters.properties).sort(), [
        'exclude_genres', 'format', 'genres', 'limit', 'min_score', 'query', 'sort', 'status', 'tags',
    ]);
    assert.equal(entry!.definition.function.parameters.required, undefined);
    assert.match(entry!.definition.function.description, /アニメ/);
    assert.match(entry!.definition.function.description, /タイトル/);
    assert.equal(searchAnimeDefinition.function.name, 'search_anime');
    assert.deepEqual(searchAnimeDefinition.function.parameters.properties.format.enum, ['TV', 'MOVIE', 'OVA']);
    assert.deepEqual(searchAnimeDefinition.function.parameters.properties.status.enum, ['FINISHED', 'RELEASING', 'NOT_YET_RELEASED']);
});

test('search_anime guides the model to keep mood words out of query', () => {
    const queryDescription = searchAnimeDefinition.function.parameters.properties.query.description;
    const tagsDescription = searchAnimeDefinition.function.parameters.properties.tags.description;
    assert.match(queryDescription, /タイトル/);
    assert.match(queryDescription, /genres\/tags/);
    assert.match(tagsDescription, /雰囲気/);
    assert.match(tagsDescription, /AniList/);
    assert.match(tagsDescription, /英語/);
});

test('search_anime integrates with routing, formatting, status and batch helpers', () => {
    assert.ok(selectStaffToolNames('今期のおすすめアニメを教えて').has('search_anime'));
    assert.ok(selectStaffToolNames('Frierenに似たanimeは？').has('search_anime'));
    assert.equal(selectStaffToolNames('やほ〜！').has('search_anime'), false);

    const described = describeStaffTool({
        name: 'search_anime',
        arguments: JSON.stringify({ genres: ['Drama'], format: 'TV' }),
        phase: '実行中',
    });
    assert.match(described.name, /アニメ検索/);
    assert.match(described.value, /Drama/);

    assert.equal(isReadOnlyTool('search_anime', '{}'), true);
    assert.equal(toolStepArguments('search_anime', JSON.stringify({ query: 'Frieren', limit: 3 })), JSON.stringify({ query: 'Frieren' }));
});
