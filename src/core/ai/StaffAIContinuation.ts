import { MessageFlags, type Message } from 'discord.js';
import type { AIConversationEntry } from './AIConversationHistory.js';
import { database } from '../persistence/Database.js';

export interface StaffContinuationOffer {
    kind: 'sandbox-health-check';
    provenance: 'staff-slash-sandbox-inquiry';
    offeredAt: number;
    state: 'pending' | 'claimed' | 'cancelled';
}

const OFFER_TTL_MS = 15 * 60_000;

function normalize(prompt: string): string {
    return prompt.normalize('NFKC').trim().replace(/[。.!?]+$/u, '').trimEnd();
}

export function staffSandboxIntent(prompt: string): 'inquiry' | 'health-check' | undefined {
    const text = normalize(prompt);
    if (/^(?:staff aiの)?(?:サンドボックス|sandbox)(?:について(?:教えて(?:ください)?|説明して(?:ください)?)?|(?:って|とは|は)?(?:何(?:ですか|ができる(?:の)?)?|使え(?:る(?:の)?|ますか)|どんなもの(?:ですか)?)|で何ができる(?:の)?)?$/iu.test(text)
        || /^(?:what (?:is|can i do with)|tell me about) (?:the )?sandbox$/iu.test(text)) return 'inquiry';
    if (/^(?:サンドボックス|sandbox)(?:の動作確認(?:を)?(?:して(?:ください)?|お願い(?:します)?)?|で(?:動作確認(?:を)?(?:して(?:ください)?|お願い(?:します)?)|コマンド(?:選び)?は任せ(?:るよ?|ます)))(?:ね)?$/iu.test(text)
        || /^(?:run|do) (?:a )?sandbox (?:health|smoke) check$/iu.test(text)) return 'health-check';
}

export function staffContinuationReply(prompt: string): 'delegate' | 'cancel' | undefined {
    const text = normalize(prompt);
    if (/^(?:コマンド(?:選び)?(?:は|を)任せ(?:るよ?|ます)|(?:you (?:can )?)?choose the command|i(?:'ll| will) leave the command to you)$/iu.test(text)) return 'delegate';
    if (/^(?:やめて(?:ください)?|実行しないで(?:ください)?|キャンセル(?:して(?:ください)?)?|取り消して(?:ください)?|cancel|never mind|do not run)$/iu.test(text)) return 'cancel';
}

export function isPendingStaffContinuation(entry: AIConversationEntry, now: number): boolean {
    const offer = entry.staffContinuation;
    return !!entry.staffReplyMessageId && !entry.incomplete && !!entry.response?.trim()
        && offer?.kind === 'sandbox-health-check' && offer.provenance === 'staff-slash-sandbox-inquiry'
        && offer.state === 'pending' && offer.offeredAt <= now && now - offer.offeredAt < OFFER_TTL_MS;
}

export function verifiedStaffContinuation(entry: AIConversationEntry | undefined, target: Message | undefined,
    replyTargetId: string | undefined, actor: {id: string; timestamp: number}, botId: string | undefined): AIConversationEntry | undefined {
    if (!entry?.staffContinuation || !target || !replyTargetId || !botId || !isPendingStaffContinuation(entry, Date.now())) return;
    if (entry.staffReplyMessageId === replyTargetId && target.id === replyTargetId
        && entry.userId === actor.id && actor.timestamp >= entry.staffContinuation.offeredAt
        && target.guildId === entry.guildId && target.channelId === entry.channelId
        && target.author.id === botId && !target.webhookId && !target.flags.has(MessageFlags.Ephemeral)) return entry;
}

/** Called under the foreground Staff AI queue before the effect or cancellation. */
export async function settleStaffContinuation(entry: AIConversationEntry, state: 'claimed' | 'cancelled'): Promise<boolean> {
    if (!entry.guildId) return false;
    const key = `Guild/${entry.guildId}/dataset`;
    const rows = await database.get<AIConversationEntry[]>(entry.guildId, key, []) ?? [];
    const index = rows.findLastIndex(row => row.id === entry.id && row.guildId === entry.guildId
        && row.channelId === entry.channelId && row.userId === entry.userId && row.staffReplyMessageId === entry.staffReplyMessageId);
    const current = rows[index];
    if (!current?.staffContinuation || !isPendingStaffContinuation(current, Date.now())) return false;
    const updated = rows.slice();
    updated[index] = {...current, staffContinuation: {...current.staffContinuation, state}};
    await database.set(entry.guildId, key, updated);
    return true;
}
