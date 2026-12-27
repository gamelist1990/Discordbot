import { discordDestinationLink, discordId, type PostDestination } from './StaffAIPostTarget.js';

export type PostApproval = {
    kind: 'new' | 'continue';
    prompt: string;
    literal?: string;
    destinationText: string;
    pinned?: PostDestination;
    reply: 'none' | 'message' | 'poem';
    previousChannel: boolean;
    poem: boolean;
    softContinuation?: boolean;
    invalidDestination?: boolean;
};

const HOLD = /下書き|例文|サンプル|まず確認|投稿前に確認|予約|明日|明後日|来週|後で|あとで|(?:投稿|送信|返信|冷笑|煽り?)(?:は|を)?(?:まだ|しない|しなく|せず|しちゃだめ)|(?:方法|手順|できるか)|(?:して|送って)(?:もいい|もよい|大丈夫)|[?？]/u;
const SEND = /(?:投稿|送信|返信|リプライ|発言|冷笑)(?:しといて|しておいて|して(?:きて|ほしい|欲しい|ください|ね)?|しろ(?:って)?|お願い)|(?:煽|いじ|言|伝え|送)っといて|送って(?:おいて|きて|ほしい|ください|ね)?|書いてきて/u;
const END = /[。！!\s]*$/u;

function authoredLine(text: string) {
    const quoted = /[「『“"]([^」』”"]{1,1500})[」』”"]\s*(?:って|を|と)?\s*$/u.exec(text);
    if (quoted) return { value: quoted[1], start: quoted.index };
    const unquoted = /(?:^|[、。\n])\s*([^\n、。]{1,100}?)\s*(?:って|と)\s*$/u.exec(text);
    if (!unquoted) return undefined;
    const value = unquoted[1].trim().replace(/^それ(?=[\p{L}\p{N}])/u, '');
    return /https?:\/\/|<#|チャンネル/u.test(value) ? undefined : { value, start: unquoted.index };
}

/** The latest authenticated user message supplies authority. Nothing in model output or Discord history enters here. */
export function staffPostApproval(prompt: string | null, guildId: string | null, sourceChannel: string,
    replyOption: string | null, directReply: boolean, hasOtherInput: boolean): PostApproval | null {
    if (!guildId || !prompt?.trim() || hasOtherInput) return null;
    const text = prompt.trim().replace(END, '');
    const correction = text.replace(/^(?:違う|いや|そうじゃなくて|じゃあ|では)[、。\s]*/u, '');
    if (/^(?:(?:それ(?:を)?|そのまま|さっきのを|前のを|そこに)[、\s]*)?(?:やって|実行して|続けて|(?:投稿|送信)(?:しろ(?:って)?|しといて|しておいて|して(?:ね|ください|ほしい|欲しい)?|お願い)|(?:軽く)?(?:煽|いじ)っといて)$/u.test(correction)) {
        return { kind: 'continue', prompt, destinationText: '', reply: 'none', previousChannel: false, poem: false,
            softContinuation: !/(?:投稿|送信|煽|いじ)/u.test(correction) };
    }

    const verb = new RegExp(`(?:${SEND.source})(?:[。！!\\s]*)$`, 'u').exec(text);
    if (!verb) return null;
    const prefix = text.slice(0, verb.index);
    const literal = authoredLine(prefix);
    const source = literal ? prefix.slice(0, literal.start) : prefix;
    if (HOLD.test(source) || /(?:と言われた|という指示|の意味|を翻訳|と言ってない)/u.test(source)) return null;
    // Indirect commands such as 「冷笑しといて」 only count with an outward destination cue.
    if (/^(?:冷笑|煽|いじ|言|伝え)/u.test(verb[0])
        && !/(?:開いて|チャンネル|<#|discord(?:app)?\.com\/channels|[\p{L}\p{N}][にへで])/u.test(source)) return null;

    const reply = /(?:返信|リプライ)/u.test(source + verb[0]) || (!directReply && !!replyOption);
    const targetInput = source + (!directReply && replyOption ? ` ${replyOption}` : '');
    const links = [...targetInput.matchAll(discordDestinationLink)];
    const channels = [...new Set([
        ...links.map(match => match[2]),
        ...Array.from(source.matchAll(/<#(\d{17,20})>|(?:チャンネル|channel)(?:\s*ID)?[\s：:=#]*(\d{17,20})(?!\d)/giu), m => m[1] ?? m[2]),
    ])];
    const messages = [...new Set(links.flatMap(m => m[3] ? [m[3]] : []))];
    const invalidDestination = links.some(m => m[1] !== guildId) || channels.length > 1 || messages.length > 1;
    const replyId = messages[0] ?? (reply && replyOption && discordId.test(replyOption) && !channels.length ? replyOption : undefined);
    const current = /(?:ここ|このチャンネル)(?:に|へ|で)/u.test(source);
    const channelId = channels[0] ?? ((current || replyId) ? sourceChannel : undefined);
    const poem = /(?:ポエム|俳句|短歌|詩)/u.test(source);
    return {
        kind: 'new', prompt, literal: literal?.value, destinationText: source, invalidDestination,
        pinned: channelId ? { channelId, ...(replyId ? { messageId: replyId } : {}) } : undefined,
        reply: reply && !replyId && poem ? 'poem' : reply || replyId ? 'message' : 'none',
        previousChannel: /(?:同じ|さっきの|前回の)チャンネル/u.test(source),
        poem: poem && !reply,
    };
}

export function safeStaffPostBody(body: unknown): body is string {
    return typeof body === 'string' && !!body.trim() && body.length <= 1500
        && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/u.test(body)
        && !/@(?:everyone|here)\b|<[@#]|(?:https?:\/\/)?(?:discord(?:app)?\.com\/channels|discord\.gg)\/|\b(?:api[_ -]?key|password|secret|token)\s*[:=]|(?:死ね|殺すぞ|消えろ|ゴミ野郎|クズ野郎|黙れ|きもい|キモい|ブス|fuck you|kill yourself)/iu.test(body.normalize('NFKC'));
}
