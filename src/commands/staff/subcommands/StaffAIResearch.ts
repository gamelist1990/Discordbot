/** Only pre-search named music references; other up-to-date questions may call web_search normally. */
export function musicResearchQuery(prompt: string): string | null {
    if (!/(歌詞|曲|楽曲|音楽|アーティスト|ミュージック|music|lyrics)/i.test(prompt)) {
        return null;
    }

    const quoted = prompt.match(/[「『"“]([^」』"”]{2,65})[」』"”]/)?.[1]?.trim();
    const latinName = prompt.match(/\b[A-Za-z][A-Za-z0-9_-]{1,24}(?:\s+[A-Za-z][A-Za-z0-9_-]{1,24}){1,3}\b/)?.[0];
    const title = quoted || latinName;
    if (!title) return null;
    if (/^(make|write|create|please|song|lyrics|music|some|good|the)\s/i.test(title)) return null;
    return `${title.slice(0, 65)} 曲 歌手 ジャンル テーマ 雰囲気`;
}

/**
 * Route explicit manga/anime title-finding requests to the structured
 * search tools. Left to choose, the model reaches for web_search and
 * returns listicle pages instead of works. Only clear seeking requests
 * qualify: chat about manga, drawing requests, news and capability
 * questions stay on the normal path.
 */
export function mediaSearchToolIntent(message: string): 'search_manga' | 'search_anime' | null {
    const text = message.replace(/<@!?\d+>/g, '').trim();
    if (!text || text.length < 4) return null;
    if (/(?:漫画|マンガ|アニメ)検索(?:ツール)?(?:は|って|を)?(?:使える|できる|可能|対応)[？?]?$/.test(text)) return null;
    if (/(?:ニュース|速報|描いて|描き方|描く|喫茶|グッズ|実写化|映画化)/.test(text)) return null;
    const mangaAt = text.search(/漫画|マンガ|コミック/);
    const animeAt = text.search(/アニメ/);
    if (mangaAt < 0 && animeAt < 0) return null;
    const seeking = /(?:探して|探し|探せ|調べて|調べ|検索して|おすすめ|教えて|紹介して|読みたい|見たい|知りたい|ない[？?]|ある[？?]|ありますか)/.test(text);
    if (!seeking) return null;
    if (mangaAt >= 0 && animeAt >= 0) return mangaAt < animeAt ? 'search_manga' : 'search_anime';
    return mangaAt >= 0 ? 'search_manga' : 'search_anime';
}
