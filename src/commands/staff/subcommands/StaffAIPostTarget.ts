import { ChannelType, type Channel } from 'discord.js';
import type { AIConversationEntry } from '../../../core/ai/AIConversationHistory.js';

export const discordId = /^\d{17,20}$/u;
export const discordDestinationLink = /https?:\/\/(?:www\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})(?:\/(\d{17,20}))?(?![\d/])/giu;

export interface PostDestination {
    channelId: string;
    messageId?: string;
}

export function normalizePostChannel(name: string): string {
    return name.normalize('NFKC').toLowerCase().replace(/[^\p{Letter}\p{Number}]/gu, '');
}

export function staffPostChannelMatch(requested: string, candidate: string): number {
    const a = normalizePostChannel(requested), b = normalizePostChannel(candidate);
    if (a === b && a) return 2;
    const voiceAlias = /^vc(?:組)?(?:の)?(?:専用)?雑談$/u;
    return voiceAlias.test(a) && voiceAlias.test(b) ? 1 : 0;
}

export function scopedStaffHistory(entries: AIConversationEntry[], guildId: string, channelId: string, actor: string): AIConversationEntry[] {
    return entries.filter(e => e.userId === actor && e.channelId === channelId && (!e.guildId || e.guildId === guildId)
        && (!e.incomplete || e.staffPostState === 'unknown')).slice(-12);
}

const eligible = new Set([ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement,
    ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);

export function isStaffPostChannel(channel: Channel | null, guildId: string) {
    return channel !== null && channel.isSendable() && 'guild' in channel && channel.guildId === guildId
        && eligible.has(channel.type) && !(channel.isThread() && (channel.archived || channel.locked));
}
