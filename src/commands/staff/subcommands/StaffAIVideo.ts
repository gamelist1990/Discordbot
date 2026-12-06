import type { OpenAIChatCompletionMessage, OpenAIContentPart } from '../../../types/openai.js';

export const MAX_STAFF_VIDEO_BYTES = 5 * 1024 * 1024;
const CDN = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

type Attachment = { url: string; name?: string | null; contentType?: string | null; size?: number };

export function staffMp4Part(file: Attachment): OpenAIContentPart | null {
    const mime = file.contentType?.split(';', 1)[0]?.trim().toLowerCase();
    const mp4 = mime === 'video/mp4' || ((!mime || mime === 'application/octet-stream') && /\.mp4$/i.test(file.name ?? ''));
    if (!mp4 || (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_STAFF_VIDEO_BYTES))) return null;
    try {
        const url = new URL(file.url);
        if (url.protocol !== 'https:' || !CDN.has(url.hostname) || url.username || url.password || url.port) return null;
        return { type: 'video_url', video_url: { url: file.url } };
    } catch {
        return null;
    }
}

/** Only one native clip is accepted by Strata; an explicit attachment (last) wins over quoted media. */
export function retainOneStaffVideo(messages: OpenAIChatCompletionMessage[]): void {
    let selected: OpenAIContentPart | undefined;
    for (let i = messages.length - 1; i >= 0 && !selected; i--) {
        const content = messages[i]?.content;
        if (Array.isArray(content)) selected = content.find(part => part.type === 'video_url');
    }
    if (!selected) return;
    for (const message of messages) {
        if (Array.isArray(message.content)) {
            message.content = message.content.filter(part => part.type === 'text' || part === selected);
            if (message.content.length === 0) message.content = '[参考メディアは省略。指定された動画のみ添付]';
        }
    }
}
