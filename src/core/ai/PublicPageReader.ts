import { htmlPageMarkdown } from './HtmlPageMarkdown.js';
import { config } from '../../config.js';
import { assertSafeHttpUrl } from '../ChatAIChannel/tools/urlSafety.js';
import type { ToolHandler } from '../../types/openai.js';

const MAX_BYTES = 512 * 1024;
const MAX_CHARS = 16000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function browserFailure(reason: string): string {
    const code = /Google News aggregator/i.test(reason) ? 'NEWS_AGGREGATOR'
        : /empty|insufficient.*body/i.test(reason) ? 'BODY_EMPTY'
        : /ENOTFOUND|EAI_AGAIN|DNS/i.test(reason) ? 'DNS_NOT_FOUND'
        : /timeout|timed out/i.test(reason) ? 'TIMEOUT'
        : /HTTP\s+(\d{3})/i.test(reason) ? `HTTP_${reason.match(/HTTP\s+(\d{3})/i)![1]}`
        : /captcha|challenge|access denied/i.test(reason) ? 'ACCESS_CHALLENGE'
        : /blocked.*private|blocked.*local|blocked.*public/i.test(reason) ? 'PRIVATE_NETWORK'
        : /unsupported content type/i.test(reason) ? 'UNSUPPORTED_TYPE' : 'BROWSER_UNAVAILABLE';
    return `FETCH_ERROR: ${code}: ${reason.slice(0, 300)}\n本文は確認できていません。URLを推測して改変せず、検索結果やユーザー指定の正確なリンクを使ってください。`;
}

function unescapeJsonString(raw?: string): string {
    if (!raw) return '';
    try {
        return JSON.parse(`"${raw}"`);
    } catch {
        return raw.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
}

function decodeHtmlEntities(text: string): string {
    return text
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&#x27;/g, "'");
}

function extractYouTubeVideoId(urlStr: string): { id: string; isShorts: boolean } | null {
    try {
        const u = new URL(urlStr);
        const host = u.hostname.replace(/^www\./i, '').toLowerCase();
        if (host === 'youtu.be') {
            const id = u.pathname.replace(/^\/+/, '').split('/')[0];
            if (/^[A-Za-z0-9_-]{11}$/.test(id)) return { id, isShorts: false };
            return null;
        }
        if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
            const shorts = u.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})/);
            if (shorts) return { id: shorts[1], isShorts: true };
            const watchId = u.searchParams.get('v');
            if (watchId && /^[A-Za-z0-9_-]{11}$/.test(watchId)) return { id: watchId, isShorts: false };
            const alt = u.pathname.match(/^\/(?:embed|live|v)\/([A-Za-z0-9_-]{11})/);
            if (alt) return { id: alt[1], isShorts: false };
        }
    } catch { /* ignore */ }
    return null;
}

async function readYouTube(url: string, videoId: string, isShorts: boolean): Promise<string | null> {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
    try {
        const [oembedRes, htmlRes] = await Promise.allSettled([
            fetch(oembedUrl, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': BROWSER_UA } }),
            fetch(watchUrl, {
                signal: AbortSignal.timeout(10000),
                headers: {
                    'user-agent': BROWSER_UA,
                    'accept-language': 'ja,en-US;q=0.9,en;q=0.8',
                    'cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+667',
                },
            }),
        ]);

        let title = '';
        let channel = '';
        let channelUrl = '';
        if (oembedRes.status === 'fulfilled' && oembedRes.value.ok) {
            const o = await oembedRes.value.json() as { title?: string; author_name?: string; author_url?: string };
            if (o.title) title = o.title.trim();
            if (o.author_name) channel = o.author_name.trim();
            if (o.author_url) channelUrl = o.author_url.trim();
        }

        let shortDesc = '';
        let lengthSec = '';
        let views = '';
        let pubDate = '';
        let category = '';
        if (htmlRes.status === 'fulfilled' && htmlRes.value.ok) {
            const html = await htmlRes.value.text();
            if (!title) {
                const m = html.match(/<meta name="title" content="([^"]*)"/);
                if (m?.[1]) title = decodeHtmlEntities(m[1]).trim();
            }
            if (!channel) {
                const m = html.match(/"ownerChannelName":"((?:[^"\\]|\\.)*)"/);
                if (m?.[1]) channel = unescapeJsonString(m[1]).trim();
            }
            const descMatch = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
            if (descMatch?.[1]) {
                shortDesc = unescapeJsonString(descMatch[1]).trim();
            } else {
                const metaDesc = html.match(/<meta name="description" content="([^"]*)"/);
                if (metaDesc?.[1]) shortDesc = decodeHtmlEntities(metaDesc[1]).trim();
            }
            lengthSec = html.match(/"lengthSeconds":"(\d+)"/)?.[1] ?? '';
            views = html.match(/"viewCount":"(\d+)"/)?.[1] ?? '';
            pubDate = html.match(/"publishDate":"([^"]+)"/)?.[1] ?? '';
            const catMatch = html.match(/"category":"((?:[^"\\]|\\.)*)"/);
            if (catMatch?.[1]) category = unescapeJsonString(catMatch[1]).trim();
        }

        if (!title && !shortDesc) return null;

        const lines: string[] = [
            `URL: ${url}`,
            `Canonical URL: ${isShorts ? `https://www.youtube.com/shorts/${videoId}` : watchUrl}`,
            `Mode: YouTube metadata (free oEmbed + watch HTML)`,
            `Type: ${isShorts ? 'YouTube Shorts' : 'YouTube Video'}`,
            ...(title ? [`Title: ${title}`] : []),
            ...(channel ? [`Channel: ${channel}${channelUrl ? ` (${channelUrl})` : ''}`] : []),
            ...(lengthSec ? [`Duration: ${lengthSec}s`] : []),
            ...(views ? [`Views: ${Number(views).toLocaleString('en-US')}`] : []),
            ...(pubDate ? [`Published: ${pubDate}`] : []),
            ...(category ? [`Category: ${category}`] : []),
            '',
            shortDesc ? `Description:\n${shortDesc.slice(0, MAX_CHARS)}` : '(概要欄は空です)',
        ];
        return lines.join('\n');
    } catch {
        return null;
    }
}

function extractXStatus(urlStr: string): { user: string; id: string } | null {
    try {
        const u = new URL(urlStr);
        const host = u.hostname.replace(/^(?:www\.|mobile\.)/i, '').toLowerCase();
        if (!['x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com'].includes(host)) return null;
        const m = u.pathname.match(/^\/(?:([^/]+)\/)?status(?:es)?\/(\d+)/i);
        if (!m) return null;
        return { user: m[1] || 'i', id: m[2] };
    } catch {
        return null;
    }
}

async function readXStatus(url: string, user: string, id: string): Promise<string | null> {
    // 1. Primary: free api.fxtwitter.com
    try {
        const apiUrl = `https://api.fxtwitter.com/${encodeURIComponent(user)}/status/${id}`;
        const res = await fetch(apiUrl, {
            signal: AbortSignal.timeout(10000),
            headers: { 'user-agent': BROWSER_UA, 'accept': 'application/json' },
        });
        if (res.ok) {
            const data = await res.json() as {
                code?: number;
                tweet?: {
                    url?: string;
                    text?: string;
                    created_at?: string;
                    likes?: number;
                    retweets?: number;
                    replies?: number;
                    views?: number;
                    author?: { name?: string; screen_name?: string };
                    quote?: {
                        url?: string;
                        text?: string;
                        author?: { name?: string; screen_name?: string };
                    };
                    media?: {
                        all?: Array<{ type?: string; url?: string; altText?: string; width?: number; height?: number }>;
                    };
                    article?: { title?: string; preview_text?: string };
                };
            };
            const t = data.tweet;
            if (t) {
                const lines: string[] = [
                    `URL: ${url}`,
                    `Canonical URL: ${t.url || `https://x.com/${user}/status/${id}`}`,
                    'Mode: X/Twitter post (free fxtwitter API)',
                    ...(t.author ? [`Author: ${t.author.name || ''} (@${t.author.screen_name || user})`] : []),
                    ...(t.created_at ? [`Posted at: ${t.created_at}`] : []),
                ];
                const stats: string[] = [];
                if (typeof t.likes === 'number') stats.push(`Likes: ${t.likes.toLocaleString('en-US')}`);
                if (typeof t.retweets === 'number') stats.push(`Retweets: ${t.retweets.toLocaleString('en-US')}`);
                if (typeof t.replies === 'number') stats.push(`Replies: ${t.replies.toLocaleString('en-US')}`);
                if (typeof t.views === 'number') stats.push(`Views: ${t.views.toLocaleString('en-US')}`);
                if (stats.length) lines.push(`Engagement: ${stats.join(' | ')}`);

                lines.push('', t.text ? t.text.slice(0, MAX_CHARS) : '(テキスト本文なし)');

                if (t.article?.title || t.article?.preview_text) {
                    lines.push('', `Article: ${t.article.title || ''}`, t.article.preview_text || '');
                }

                if (t.quote) {
                    const qa = t.quote.author ? `${t.quote.author.name || ''} (@${t.quote.author.screen_name || ''})` : '';
                    lines.push('', `Quoted Post${qa ? ` by ${qa}` : ''}:`, (t.quote.text || '').slice(0, 2000));
                }

                const mediaList = t.media?.all ?? [];
                if (mediaList.length > 0) {
                    lines.push('', `Attached Media (${mediaList.length}):`);
                    for (const [idx, m] of mediaList.slice(0, 8).entries()) {
                        const alt = m.altText ? ` | alt: ${m.altText.replace(/\s+/g, ' ').slice(0, 200)}` : '';
                        lines.push(`- [${idx + 1}] ${m.type || 'media'}: ${m.url || ''}${alt}`);
                    }
                    if (mediaList.length > 8) lines.push(`- ...ほか ${mediaList.length - 8} 件`);
                }
                return lines.join('\n');
            }
        }
    } catch { /* fall through to oEmbed */ }

    // 2. Fallback: free publish.twitter.com/oembed
    try {
        const canonical = `https://x.com/${user}/status/${id}`;
        const oembed = await fetch(`https://publish.twitter.com/oembed?url=${encodeURIComponent(canonical)}&omit_script=true`, {
            signal: AbortSignal.timeout(8000),
            headers: { 'user-agent': BROWSER_UA },
        });
        if (oembed.ok) {
            const j = await oembed.json() as { author_name?: string; author_url?: string; html?: string };
            const text = decodeHtmlEntities((j.html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim());
            if (text) {
                return [
                    `URL: ${url}`,
                    `Canonical URL: ${canonical}`,
                    'Mode: X/Twitter post (free publish.twitter.com oEmbed)',
                    ...(j.author_name ? [`Author: ${j.author_name}${j.author_url ? ` (${j.author_url})` : ''}`] : []),
                    '',
                    text.slice(0, MAX_CHARS),
                ].join('\n');
            }
        }
    } catch { /* ignore */ }
    return null;
}

async function readBrowser(url: string): Promise<string> {
    try {
        const baseEndpoint = (config.pexAi.webSearchEndpoint || config.pexAi.endpoint).replace(/\/$/, '');
        const response = await fetch(`${baseEndpoint}/web/read`, {
            method: 'POST', headers: {'content-type': 'application/json',
                ...(config.pexAi.apiKey ? {authorization: `Bearer ${config.pexAi.apiKey}`} : {})},
            body: JSON.stringify({url}), signal: AbortSignal.timeout(25_000),
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            return `FETCH_ERROR: BROWSER_UNAVAILABLE: Chrome取得API HTTP ${response.status}。EndPointのビルド・再起動と /v1/web/read を確認してください。本文は取得していません。`;
        }
        const page = await response.json() as {status?: string; markdown?: string; error?: string;
            final_url?: string; title?: string; http_status?: number; fetched_at?: string;
            media?: Array<{ url?: string; media_type?: string; alt?: string; poster?: string; width?: number; height?: number }>};
        if (page.status !== 'ok') return browserFailure(page.error || 'browser returned no successful page');
        if (typeof page.http_status === 'number' && page.http_status >= 400) return browserFailure(`HTTP ${page.http_status}`);
        const body = typeof page.markdown === 'string' ? page.markdown.trim() : '';
        if (body.replace(/\s/g, '').length < 30 || /^Title:\s*$/i.test(body)) return browserFailure('empty or insufficient page body');
        const finalUrl = page.final_url || url;
        if (new URL(finalUrl).hostname === 'news.google.com' && /^\/(?:rss\/)?(?:articles|read)\//.test(new URL(finalUrl).pathname)) {
            return browserFailure('Google News aggregator did not resolve to publisher');
        }
        const clean = (value: string) => value.replace(/[\r\n]/g, ' ');
        const mediaItems = Array.isArray(page.media) ? page.media.filter(m => m?.url) : [];
        return [`URL: ${clean(url)}`, `Final URL: ${clean(finalUrl)}`, `HTTP: ${page.http_status ?? 200}`,
            'Mode: readable (Real Browser / Pooled Chrome Tab)', `Body characters: ${body.length}`,
            ...(mediaItems.length ? [`Media items: ${mediaItems.length} (${[...new Set(mediaItems.map(m => m.media_type || 'image'))].join(', ')})`] : []),
            ...(page.title ? [`Title: ${clean(page.title)}`] : []),
            ...(page.fetched_at ? [`Fetched at: ${clean(page.fetched_at)}`] : []), '',
            body.slice(0, MAX_CHARS), body.length > MAX_CHARS ? '[truncated]' : ''].join('\n');
    } catch (error) { return browserFailure(error instanceof Error ? error.message : String(error)); }
}

async function tryBrowserFallback(url: string, primaryError: string): Promise<string> {
    const rendered = await readBrowser(url);
    return rendered.startsWith('FETCH_ERROR:') ? primaryError : rendered;
}

/** Node fetch + free YouTube/X native readers + automatic local Headless Chrome fallback. */
export const fetchPublicPage: ToolHandler = async args => {
    let url = String(args?.url ?? '').trim();
    const initial = await assertSafeHttpUrl(url);
    if (!initial.ok) return initial.reason.includes('DNS解決に失敗')
        ? 'FETCH_ERROR: DNS_NOT_FOUND: ホスト名を解決できません。検索結果のURLを正確に使い、URLを推測して作成しないでください。'
        : 'FETCH_BLOCKED: ' + initial.reason;

    if (args?.mode !== 'raw') {
        const yt = extractYouTubeVideoId(url);
        if (yt) {
            // Primary: real Chrome tab (resilient to HTML/consent changes, returns Markdown + thumbnail)
            const browserYt = await readBrowser(url);
            if (!browserYt.startsWith('FETCH_ERROR:')) return browserYt;
            // Fallback: free oEmbed + HTML metadata
            const ytResult = await readYouTube(url, yt.id, yt.isShorts);
            if (ytResult) return ytResult;
        }
        const xStatus = extractXStatus(url);
        if (xStatus) {
            // Primary: real Chrome tab (GraphQL passive capture + semantic DOM + embed fallback, images & GIFs)
            const browserX = await readBrowser(url);
            if (!browserX.startsWith('FETCH_ERROR:')) return browserX;
            // Fallback: free fxtwitter / publish.twitter.com oEmbed
            const xResult = await readXStatus(url, xStatus.user, xStatus.id);
            if (xResult) return xResult;
        }
    }

    if (args?.mode === 'browser') return readBrowser(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
        for (let n = 0; n <= 4; n++) {
            const safe = await assertSafeHttpUrl(url);
            if (!safe.ok) return 'FETCH_BLOCKED: ' + safe.reason;
            const response = await fetch(url, {
                redirect: 'manual',
                signal: controller.signal,
                headers: {
                    'user-agent': BROWSER_UA,
                    'accept-language': 'ja,en-US;q=0.9,en;q=0.8',
                },
            });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => {});
                if (!location || n === 4) return 'FETCH_ERROR: REDIRECT: リダイレクトを解決できません。';
                url = new URL(location, url).toString();
                continue;
            }
            if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                const err = `FETCH_ERROR: HTTP_${response.status}: 本文を取得できませんでした。`;
                if (args?.mode !== 'raw' && [401, 403, 429].includes(response.status)) {
                    return tryBrowserFallback(url, err);
                }
                return err;
            }
            const type = response.headers.get('content-type') ?? '';
            if (!/^(text\/|application\/(?:json|xml|javascript|[^;]*\+json))/i.test(type)) {
                await response.body?.cancel().catch(() => {});
                return `FETCH_UNSUPPORTED: HTTP ${response.status} Content-Type: ${type}`;
            }
            const reader = response.body?.getReader();
            const buffers: Buffer[] = [];
            let total = 0, truncated = false;
            if (reader) {
                try {
                    for (;;) {
                        const next = await reader.read();
                        if (next.done) break;
                        const buffer = Buffer.from(next.value);
                        const left = MAX_BYTES - total;
                        buffers.push(buffer.subarray(0, left));
                        total += Math.min(left, buffer.length);
                        if (buffer.length >= left) { truncated = true; break; }
                    }
                } finally {
                    if (truncated) await reader.cancel().catch(() => {});
                    reader.releaseLock();
                }
            }
            const raw = Buffer.concat(buffers, total).toString('utf8');
            if (!raw.trim()) {
                const err = 'FETCH_ERROR: BODY_EMPTY: レスポンス本文が空です。';
                return args?.mode !== 'raw' ? tryBrowserFallback(url, err) : err;
            }
            const current = new URL(url);
            if (args?.mode !== 'raw' && current.hostname === 'news.google.com'
                && /^\/(?:rss\/)?(?:articles|read)\//.test(current.pathname)) {
                return 'FETCH_ERROR: NEWS_AGGREGATOR: Google Newsの集約URLで元記事の本文を取得できません。元記事の正確なURLを使用してください。';
            }
            const parsed = args?.mode !== 'raw' && /html/i.test(type) ? htmlPageMarkdown(raw, url) : undefined;
            const body = parsed?.markdown ?? raw;
            if (!body.trim()) {
                const err = parsed?.hasScripts
                    ? 'FETCH_ERROR: JS_REQUIRED: HTMLに記事本文がありません。JavaScript描画が必要な可能性があります。'
                    : 'FETCH_ERROR: BODY_EMPTY: HTMLから本文を取得できません。タイトルやメタデータは本文として数えません。';
                return args?.mode !== 'raw' ? tryBrowserFallback(url, err) : err;
            }
            if (parsed && (/^(just a moment|access denied|verify you are human|robot check)/i.test(parsed.title)
                || body.length < 3000 && /captcha|verify (that )?you are human|unusual traffic|人間であることを確認/i.test(body))) {
                const err = 'FETCH_ERROR: ACCESS_CHALLENGE: サイトが認証・CAPTCHAを表示しており、記事本文を取得できません。';
                return args?.mode !== 'raw' ? tryBrowserFallback(url, err) : err;
            }
            if (parsed && body.replace(/\s/g, '').length < 40) {
                const err = 'FETCH_ERROR: BODY_EMPTY: HTML本文が短すぎるため、記事本文を確認できていません。';
                return args?.mode !== 'raw' ? tryBrowserFallback(url, err) : err;
            }
            return [`URL: ${url}`, `HTTP: ${response.status}`, `Content-Type: ${type}`,
                `Read bytes: ${total}${truncated ? ' (truncated)' : ''}`,
                `Mode: ${args?.mode === 'raw' ? 'raw' : 'readable (Node fetch)'}`,
                ...(parsed?.title ? [`Title: ${parsed.title}`] : []), `Body characters: ${body.length}`, '',
                body.slice(0, MAX_CHARS), body.length > MAX_CHARS ? '[truncated]' : ''].join('\n');
        }
        return 'FETCH_ERROR: REDIRECT: リダイレクト上限です。';
    } catch (error) {
        return controller.signal.aborted ? 'FETCH_ERROR: TIMEOUT: HTTP取得がタイムアウトしました。'
            : 'FETCH_ERROR: NETWORK_ERROR: ' + (error instanceof Error ? error.message : String(error)).slice(0, 240);
    }
    finally { clearTimeout(timer); }
};
