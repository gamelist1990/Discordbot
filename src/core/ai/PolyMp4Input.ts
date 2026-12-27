import type { OpenAIChatCompletionMessage, OpenAIContentPart } from '../../types/openai';

const DISCORD_CDN = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const MAX_BYTES = 12 * 1024 * 1024;
const INLINE = 'data:video/mp4;base64,';
const MODEL = 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002';
export const POLY_MP4_PRIVATE_ENDPOINT = 'http://100.69.76.52:8080/v1';
const PEX_PROXY = 'http://api.pexserver.com:9000/v1';
const NOTE = '添付動画を読み込めませんでした。対応はDiscord添付のMP4を1件、12MiB・120秒までです。動画の内容は推測しないでください。';

export function isPolyMp4Route(endpoint: string, model: string): boolean {
    return process.env.PEX_POLY_MP4_INLINE === '1' && model === MODEL &&
        (endpoint.replace(/\/+$/, '') === PEX_PROXY || endpoint.replace(/\/+$/, '') === POLY_MP4_PRIVATE_ENDPOINT);
}

function allowCdn(input: string): URL | null {
    try {
        const url = new URL(input);
        if (url.protocol !== 'https:' || url.port || url.username || url.password ||
            !DISCORD_CDN.has(url.hostname) ||
            !/^\/(?:ephemeral-)?attachments\/\d+\/\d+\/[\w%.()-]+\.mp4$/i.test(url.pathname)) return null;
        return url;
    } catch { return null; }
}

function mp4Bytes(buffer: Buffer): boolean {
    return buffer.length >= 16 && buffer.length <= MAX_BYTES && buffer.toString('ascii', 4, 8) === 'ftyp';
}

export async function inlineDiscordMp4(input: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<string | null> {
    if (input.startsWith(INLINE)) {
        const payload = input.slice(INLINE.length);
        if (payload.length > 4 * Math.ceil(MAX_BYTES / 3) || payload.length % 4 !== 0 ||
            /[^A-Za-z0-9+/=]/.test(payload)) return null;
        const bytes = Buffer.from(payload, 'base64');
        return mp4Bytes(bytes) && bytes.toString('base64') === payload ? input : null;
    }
    const url = allowCdn(input);
    if (!url) return null;
    try {
        const timeout = AbortSignal.timeout(8_000);
        const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
        const res = await fetcher(url, { redirect: 'error', signal: requestSignal, headers: {
            Accept: 'video/mp4,application/octet-stream', 'Accept-Encoding': 'identity',
        } });
        const mime = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
        const declared = res.headers.get('content-length');
        if (!res.ok || !res.body || (mime !== 'video/mp4' && mime !== 'application/octet-stream') ||
            (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BYTES))) {
            await res.body?.cancel().catch(() => undefined);
            return null;
        }
        const reader = res.body.getReader();
        const pieces: Uint8Array[] = [];
        let size = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > MAX_BYTES) {
                    await reader.cancel().catch(() => undefined);
                    return null;
                }
                pieces.push(value);
            }
        } finally { reader.releaseLock(); }
        const bytes = Buffer.concat(pieces, size);
        return mp4Bytes(bytes) ? INLINE + bytes.toString('base64') : null;
    } catch { return null; } // Existing request still proceeds; no URL or file contents are logged.
}

/** Normalize at the PEX Poly output boundary, not in unrelated providers or model traffic. */
export async function preparePolyMp4Messages(messages: OpenAIChatCompletionMessage[],
    signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<OpenAIChatCompletionMessage[]> {
    let turn = -1, part = -1;
    for (let i = messages.length - 1; i >= 0 && turn < 0; i--) {
        const m = messages[i];
        if (m.role !== 'user' || !Array.isArray(m.content)) continue;
        part = m.content.findIndex(p => p.type === 'video_url');
        if (part >= 0) turn = i;
    }
    const hasVideo = messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'video_url'));
    if (!hasVideo) return messages;
    const content = turn >= 0 ? messages[turn].content as OpenAIContentPart[] : [];
    const selected = part >= 0 ? (content[part]?.video_url?.url ?? '') : '';
    const inline = selected ? await inlineDiscordMp4(selected, signal, fetcher) : null;
    return messages.map((m, i) => {
        if (!Array.isArray(m.content) || !m.content.some(p => p.type === 'video_url')) return m;
        return {...m, content: m.content.flatMap((p, j): OpenAIContentPart[] => {
            if (p.type !== 'video_url') return [p];
            if (i !== turn || j !== part) return [];
            return inline ? [{type: 'video_url', video_url: {url: inline}}] : [{type: 'text', text: NOTE}];
        })};
    });
}

/** Structural test only: these are normalized messages or the Responses shape built from them. */
export function hasInlinePolyMp4(items: Array<{content?: unknown}>): boolean {
    return items.some(item => Array.isArray(item?.content) && item.content.some(part => {
        if (part?.type === 'video_url') return part.video_url?.url?.startsWith(INLINE) === true;
        return part?.type === 'input_video' && typeof part.video_url === 'string' && part.video_url.startsWith(INLINE);
    }));
}
