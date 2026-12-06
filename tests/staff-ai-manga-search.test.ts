import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { searchMangaDefinition, searchMangaHandler } from '../src/commands/staff/subcommands/ai-tools/mangaSearch.ts';
import { registerStaffAITools } from '../src/commands/staff/subcommands/ai-tools/catalog.ts';
import { toolResultSummary } from '../src/core/ai/ToolResultSummary.ts';

function useEndpoint(): () => void {
    const previousEndpoint = config.pexAi.webSearchEndpoint;
    const previousKey = config.pexAi.apiKey;
    config.pexAi.webSearchEndpoint = 'http://manga.test/v1';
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
    title: 'Skip and Loafer',
    title_japanese: 'スキップとローファー',
    synopsis: 'A cheerful country girl starts high school in Tokyo.',
    genres: ['Romance', 'Drama'],
    tags: ['School', 'Coming of Age'],
    score: 82,
    chapters: 60,
    volumes: 8,
    status: 'FINISHED',
    format: 'MANGA',
    year: 2018,
    cover_image: 'https://example.test/cover.jpg',
    url: 'https://anilist.co/manga/1',
    piccoma_url: 'https://piccoma.com/web/search/result?word=%E3%82%B9%E3%82%AD%E3%83%83%E3%83%97',
    source: 'anilist',
};

test('search_manga builds the EndPoint request from tool args and mirrors web_search auth/timeout', async () => {
    const restoreConfig = useEndpoint();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const restoreFetch = stubFetch((url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ results: [sample], errors: [] }), { status: 200 });
    });
    try {
        const output = String(await searchMangaHandler({
            query: '  school romance  ',
            genres: ['Romance', ' Romance ', '', 42],
            tags: ['School'],
            exclude_genres: ['Horror'],
            status: 'finished',
            min_score: 140,
            sort: 'Newest',
            limit: 50,
        }));
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, 'http://manga.test/v1/manga/search');
        assert.equal(calls[0].init.method, 'POST');
        assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer test-key');
        assert.equal((calls[0].init.headers as Record<string, string>)['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
            query: 'school romance',
            genres: ['Romance'],
            tags: ['School'],
            exclude_genres: ['Horror'],
            status: 'FINISHED',
            min_score: 100,
            sort: 'newest',
            limit: 10,
        });
        assert.match(output, /漫画の検索結果 1件/);
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_manga only sends the supplied filters and clamps the default limit', async () => {
    const restoreConfig = useEndpoint();
    let body: any;
    const restoreFetch = stubFetch((_url, init) => {
        body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: [sample], errors: [] }), { status: 200 });
    });
    try {
        await searchMangaHandler({ query: 'drama' });
        assert.deepEqual(body, { query: 'drama', limit: 5 });
        await searchMangaHandler({ genres: ['Drama'], limit: 0 });
        assert.deepEqual(body, { genres: ['Drama'], limit: 1 });
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_manga formats numbered results with metadata and links', async () => {
    const restoreConfig = useEndpoint();
    const restoreFetch = stubFetch(() => new Response(JSON.stringify({
        results: [
            sample,
            {
                title: 'Untitled Work', title_japanese: null, synopsis: null,
                genres: null, tags: null, score: null, chapters: null, volumes: null,
                status: null, year: null, cover_image: null,
                url: 'https://myanimelist.net/manga/2',
                piccoma_url: 'https://piccoma.com/web/search/result?word=Untitled',
                source: 'jikan',
            },
        ],
        errors: [{ source: 'jikan', message: 'rate limited' }],
    }), { status: 200 }));
    try {
        const output = String(await searchMangaHandler({ query: 'school' }));
        assert.match(output, /^漫画の検索結果 2件:/);
        assert.match(output, /1\. Skip and Loafer（スキップとローファー）/);
        assert.match(output, /スコア: 82 \/ 状態: FINISHED \/ 形式: MANGA \/ 話数: 60 \/ 巻数: 8 \/ 発表年: 2018/);
        assert.match(output, /ジャンル: Romance, Drama/);
        assert.match(output, /タグ: School, Coming of Age/);
        assert.match(output, /あらすじ: A cheerful country girl/);
        assert.match(output, /URL: https:\/\/anilist\.co\/manga\/1/);
        assert.match(output, /Piccoma: https:\/\/piccoma\.com\/web\/search\/result/);
        assert.match(output, /2\. Untitled Work/);
        assert.match(output, /URL: https:\/\/myanimelist\.net\/manga\/2/);
        assert.match(output, /一部検索元のエラー: jikan: rate limited/);
        assert.doesNotMatch(output, /\bundefined\b|: null/);
        assert.equal(toolResultSummary('search_manga', {}, output), '漫画 2件：Skip and Loafer（スキップとローファー） / Untitled Work');
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_manga returns a clear no-results message, including source failures', async () => {
    const restoreConfig = useEndpoint();
    let response = { results: [], errors: [] };
    const restoreFetch = stubFetch(() => new Response(JSON.stringify(response), { status: 200 }));
    try {
        const empty = String(await searchMangaHandler({ tags: ['Tragedy'] }));
        assert.match(empty, /^MANGA_SEARCH_EMPTY: 条件に合う漫画が見つかりませんでした/);
        assert.equal(toolResultSummary('search_manga', {}, empty), '漫画 0件');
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
        const failed = String(await searchMangaHandler({ query: 'nonexistent' }));
        assert.match(failed, /^MANGA_SEARCH_EMPTY: .*検索元の障害: jikan: timeout/);
    } finally {
        restoreFetch2();
        restoreConfig2();
    }
});

test('search_manga returns tool errors for HTTP, network and malformed responses', async () => {
    const restoreConfig = useEndpoint();
    const restoreFetch = stubFetch(() => new Response('upstream failed', { status: 502 }));
    try {
        const http = String(await searchMangaHandler({ query: 'school' }));
        assert.equal(http, 'MANGA_SEARCH_ERROR: 漫画検索API HTTP 502');
    } finally {
        restoreFetch();
        restoreConfig();
    }

    const restoreConfig2 = useEndpoint();
    const restoreFetch2 = stubFetch(() => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    try {
        const malformed = String(await searchMangaHandler({ query: 'school' }));
        assert.match(malformed, /^MANGA_SEARCH_ERROR: 漫画検索APIの応答形式が不正です/);
    } finally {
        restoreFetch2();
        restoreConfig2();
    }

    const restoreConfig3 = useEndpoint();
    const restoreFetch3 = stubFetch(() => { throw new Error('offline'); });
    try {
        const network = String(await searchMangaHandler({ query: 'school' }));
        assert.equal(network, 'MANGA_SEARCH_ERROR: offline');
    } finally {
        restoreFetch3();
        restoreConfig3();
    }
});

test('search_manga requires at least one of query, genres or tags without calling the API', async () => {
    const restoreConfig = useEndpoint();
    let called = false;
    const restoreFetch = stubFetch(() => { called = true; return new Response('{}'); });
    try {
        for (const args of [{}, { query: '   ', genres: [], tags: ['  '] }]) {
            const output = String(await searchMangaHandler(args));
            assert.match(output, /^MANGA_SEARCH_ERROR: query・genres・tags/);
        }
        assert.equal(called, false);
    } finally {
        restoreFetch();
        restoreConfig();
    }
});

test('search_manga is registered in the Staff AI catalog with an all-optional schema', () => {
    const registered: Array<{ name: string; definition: any }> = [];
    const names = registerStaffAITools({ registerTool: (definition: any) => { registered.push({ name: definition.function.name, definition }); } } as any);
    assert.ok(names.has('search_manga'));
    const entry = registered.find(tool => tool.name === 'search_manga');
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry!.definition.function.parameters.properties).sort(), [
        'exclude_genres', 'genres', 'include_novels', 'limit', 'min_score', 'query', 'sort', 'status', 'tags',
    ]);
    assert.equal(entry!.definition.function.parameters.required, undefined);
    assert.match(entry!.definition.function.description, /漫画/);
    assert.match(entry!.definition.function.description, /ライトノベル/);
    assert.equal(searchMangaDefinition.function.name, 'search_manga');
});

test('search_manga guides the model to keep mood words out of query and forwards include_novels', async () => {
    const queryDescription = searchMangaDefinition.function.parameters.properties.query.description;
    const tagsDescription = searchMangaDefinition.function.parameters.properties.tags.description;
    assert.match(queryDescription, /タイトル/);
    assert.match(queryDescription, /genres\/tags/);
    assert.match(tagsDescription, /雰囲気/);
    assert.match(tagsDescription, /AniList/);
    assert.match(tagsDescription, /英語/);
    assert.equal(searchMangaDefinition.function.parameters.properties.include_novels.type, 'boolean');

    const restoreConfig = useEndpoint();
    let body: any;
    const restoreFetch = stubFetch((_url, init) => {
        body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: [sample], errors: [] }), { status: 200 });
    });
    try {
        await searchMangaHandler({ query: 'Naruto' });
        assert.deepEqual(body, { query: 'Naruto', limit: 5 });
        await searchMangaHandler({ genres: ['Romance'], include_novels: true });
        assert.deepEqual(body, { genres: ['Romance'], include_novels: true, limit: 5 });
        await searchMangaHandler({ genres: ['Romance'], include_novels: 'yes' });
        assert.deepEqual(body, { genres: ['Romance'], limit: 5 });
    } finally {
        restoreFetch();
        restoreConfig();
    }
});
