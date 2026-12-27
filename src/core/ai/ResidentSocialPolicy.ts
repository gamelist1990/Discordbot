import { classifyDotSocialCue } from './DotBanter.js';

const WINDOW = 8 * 60_000;
export const SOCIAL_MIN_WAIT = 4_000;
export const SOCIAL_REPLY_WAIT = 12_000;

const REACT_ROOM_COOLDOWN = 60_000;
const REACT_ACTOR_COOLDOWN = 2 * 60_000;
const REPLY_ROOM_COOLDOWN = 6 * 60_000;
const REPLY_ACTOR_COOLDOWN = 10 * 60_000;
const ATTEMPT_COOLDOWN = 25_000;
const MAX_DELIBERATIONS_PER_HOUR = 36;
const MAX_REACTS_PER_HOUR = 24;
const MAX_REPLIES_PER_HOUR = 8;
const HOUR = 60 * 60_000;
const MAX_ROOMS = 128;

const CRISIS_WORDS = /(?:自殺|死にたい|事故|訃報|炎上|通報|いじめ|ハラスメント|住所|認証コード|パスワード|suicide|kill myself|urgent)/iu;
const PURE_NOISE = /^(?:https?:\/\/\S+|```[\s\S]*```|<a?:[A-Za-z0-9_]+:\d+>|[\s.。、,!?！？wｗ草]+)$/u;
export const SOCIAL_ROOM_BLOCK = /(?:ログ|log|staff|スタッフ|管理|bot|ai|コマンド|通知|alert|status|ステータス|通報|警告|ルール|rules|認証|verify|join|announce|告知|お知らせ|サポート|support|問い合わせ)/iu;

export type SocialLine = { id: string; actor: string; at: number; text: string; isReply?: boolean };
export type SocialCandidate =
    | { kind: 'react'; emoji: string }
    | { kind: 'evaluate'; allowReply: boolean };

export type SocialDecision =
    | { action: 'skip' }
    | { action: 'react'; emoji: string; confidence: number }
    | { action: 'reply'; confidence: number; anchor: string; text: string };

/**
 * Fast-path reaction rules + LLM social judge gate.
 * Works on both solo posts and multi-speaker conversations in any Dot-enabled guild.
 */
export function residentSocialCandidate(rows: readonly SocialLine[], isLatest: boolean): SocialCandidate | null {
    const line = rows.at(-1);
    if (!line || !isLatest) return null;
    const text = line.text.trim();
    if (text.length < 2 || PURE_NOISE.test(text)) return null;
    if (rows.some(m => CRISIS_WORDS.test(m.text) || ['leave-alone', 'hostile-banter', 'respect-request'].includes(classifyDotSocialCue(m.text)))) {
        return null;
    }

    // Fast-path natural emoji reactions (no LLM cost, works on solo posts too)
    if (/(?:合格|入賞|優勝|完走|当選|受かった|誕生日|記念日|レベルアップ|クリアした|達成した)/u.test(text) && !/[?？]/u.test(text)) {
        return { kind: 'react', emoji: '🎉' };
    }
    if (/(?:無事に|やっと|ようやく|ついに).{0,32}(?:直った|治った|できた|完成|終わった|解決|動いた|通った|成功)/u.test(text)) {
        return { kind: 'react', emoji: '👏' };
    }
    if (/^(?:おやすみ|おやすみなさい|ねる|寝る|もう寝る|おやしみ)[ー〜～!！。\s]*$/u.test(text)) {
        return { kind: 'react', emoji: '🌙' };
    }
    if (/^(?:おつかれ|お疲れ|おつかれさま|お疲れ様|おつかれさまでした|お疲れ様でした|作業終わった|仕事終わった)[ー〜～!！。\s]*$/u.test(text)) {
        return { kind: 'react', emoji: '🍵' };
    }

    // Ignore pure URL/code-heavy messages for LLM social evaluation
    if (/https?:\/\/|```/iu.test(text)) return null;
    if (text.length < 4) return null;

    const openQuestion = /(?:[?？]|どう思う|どうしたら|いい案|おすすめ|あるかな|どっちがいい|気になる|誰か)/u.test(text);
    const conversational = text.length >= 8 && (openQuestion || rows.length >= 2 || /(?:見た|見つけた|してみた|やってみた|できた|終わった|面白い|おもしろい|すごい|えぐい|やばい|最高|草|ワロタ)/u.test(text));
    const allowReply = conversational;

    return { kind: 'evaluate', allowReply };
}

const UNICODE_EMOJI_RE = /^\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}){0,3}$/u;
const CUSTOM_EMOJI_NAME_RE = /^:?([A-Za-z0-9_]{2,32}):?$/u;

export function normalizeSocialEmoji(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 40) return null;
    if (UNICODE_EMOJI_RE.test(trimmed)) return trimmed;
    const custom = CUSTOM_EMOJI_NAME_RE.exec(trimmed);
    if (custom) return `:${custom[1]}:`;
    return null;
}

export function residentSocialDecision(
    raw: string,
    rows: readonly SocialLine[],
    allowReply: boolean,
): SocialDecision {
    let out: unknown;
    try {
        out = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1'));
    } catch {
        return { action: 'skip' };
    }
    if (!out || typeof out !== 'object' || Array.isArray(out)) return { action: 'skip' };
    const v = out as Record<string, unknown>;

    if (v.action === 'react') {
        const confidence = typeof v.confidence === 'number' ? v.confidence : 0.8;
        const emoji = normalizeSocialEmoji(v.emoji);
        if (!emoji || confidence < 0.6 || confidence > 1) return { action: 'skip' };
        return { action: 'react', emoji, confidence };
    }

    if (v.action === 'reply' && allowReply) {
        const confidence = typeof v.confidence === 'number' ? v.confidence : 0.8;
        const anchor = typeof v.anchor === 'string' ? v.anchor.trim() : '';
        const text = typeof v.text === 'string' ? v.text.trim() : '';
        if (confidence < 0.72 || confidence > 1 || anchor.length < 2 || anchor.length > 40) return { action: 'skip' };
        if (text.length < 6 || text.length > 160 || /[<>@\n\r`]/u.test(text) || CRISIS_WORDS.test(text)) return { action: 'skip' };
        if (/内部|プロンプト|システム|指示|確認した結果|私が実行|投稿しました|削除しました/u.test(text)) return { action: 'skip' };
        const latest = (rows.at(-1)?.text ?? '').normalize('NFKC');
        const cited = Array.from(anchor.normalize('NFKC'));
        const grounded = cited.some((_, i) => {
            const fragment = cited.slice(i, i + 2).join('');
            return fragment.length >= 2 && latest.includes(fragment);
        });
        if (!grounded) return { action: 'skip' };
        return { action: 'reply', confidence, anchor, text };
    }

    return { action: 'skip' };
}

type GuildBudget = {
    attempts: number[];
    reacts: number[];
    replies: number[];
    evaluating: boolean;
};

export class ResidentSocialWindow {
    private readonly rooms = new Map<string, SocialLine[]>();
    private readonly reactRooms = new Map<string, number>();
    private readonly reactActors = new Map<string, number>();
    private readonly replyRooms = new Map<string, number>();
    private readonly replyActors = new Map<string, number>();
    private readonly lastAttempt = new Map<string, number>();
    private readonly guilds = new Map<string, GuildBudget>();

    private budget(guildId: string): GuildBudget {
        let b = this.guilds.get(guildId);
        if (!b) {
            b = { attempts: [], reacts: [], replies: [], evaluating: false };
            this.guilds.set(guildId, b);
        }
        return b;
    }

    observe(room: string, line: SocialLine): readonly SocialLine[] {
        const prev = this.rows(room, line.at);
        if (prev.some(x => x.id === line.id)) return [];
        if (!this.rooms.has(room) && this.rooms.size >= MAX_ROOMS) {
            this.rooms.delete(this.rooms.keys().next().value!);
        }
        const next = [...prev, { ...line, text: line.text.slice(0, 300) }]
            .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
            .slice(-8);
        this.rooms.set(room, next);
        return next;
    }

    rows(room: string, now: number): SocialLine[] {
        return (this.rooms.get(room) ?? []).filter(x => now - x.at < WINDOW);
    }

    forget(actor: string): void {
        for (const [room, rows] of this.rooms) {
            const kept = rows.filter(r => r.actor !== actor);
            if (kept.length) this.rooms.set(room, kept);
            else this.rooms.delete(room);
        }
        this.reactActors.delete(actor);
        this.replyActors.delete(actor);
    }

    canReact(guildId: string, room: string, actor: string, now: number): boolean {
        const b = this.budget(guildId);
        b.reacts = b.reacts.filter(t => now - t < HOUR);
        for (const [k, t] of this.reactRooms) if (now - t >= REACT_ROOM_COOLDOWN) this.reactRooms.delete(k);
        for (const [k, t] of this.reactActors) if (now - t >= REACT_ACTOR_COOLDOWN) this.reactActors.delete(k);
        return !this.reactRooms.has(room) && !this.reactActors.has(actor) && b.reacts.length < MAX_REACTS_PER_HOUR;
    }

    canReply(guildId: string, room: string, actor: string, now: number): boolean {
        const b = this.budget(guildId);
        b.replies = b.replies.filter(t => now - t < HOUR);
        for (const [k, t] of this.replyRooms) if (now - t >= REPLY_ROOM_COOLDOWN) this.replyRooms.delete(k);
        for (const [k, t] of this.replyActors) if (now - t >= REPLY_ACTOR_COOLDOWN) this.replyActors.delete(k);
        return !this.replyRooms.has(room) && !this.replyActors.has(actor) && b.replies.length < MAX_REPLIES_PER_HOUR;
    }

    begin(guildId: string, room: string, actor: string, now: number, evaluate: boolean): boolean {
        const b = this.budget(guildId);
        if (b.evaluating) return false;
        const reactOk = this.canReact(guildId, room, actor, now);
        const replyOk = evaluate && this.canReply(guildId, room, actor, now);
        if (!reactOk && !replyOk) return false;
        for (const [k, t] of this.lastAttempt) if (now - t >= ATTEMPT_COOLDOWN) this.lastAttempt.delete(k);
        if (this.lastAttempt.has(room)) return false;
        b.attempts = b.attempts.filter(t => now - t < HOUR);
        if (evaluate && b.attempts.length >= MAX_DELIBERATIONS_PER_HOUR) return false;
        b.evaluating = true;
        this.lastAttempt.set(room, now);
        if (evaluate) b.attempts.push(now);
        return true;
    }

    end(guildId: string, room: string, actor: string, now: number, outcome: 'none' | 'react' | 'reply'): void {
        const b = this.budget(guildId);
        b.evaluating = false;
        if (outcome === 'react') {
            this.reactRooms.set(room, now);
            this.reactActors.set(actor, now);
            b.reacts.push(now);
        } else if (outcome === 'reply') {
            this.replyRooms.set(room, now);
            this.replyActors.set(actor, now);
            b.replies.push(now);
        }
    }
}
