import { database } from '../persistence/Database.js';

export type GuildEmojiMetadata = Record<string, { label: string; usage: string }>;
export const GUILD_EMOJI_METADATA_KEY = 'emoji-ai-metadata';
export function cleanEmojiMetadata(v: unknown, max: number): string {
    return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim().slice(0, max) : '';
}
export async function readGuildEmojiMetadata(guildId: string): Promise<GuildEmojiMetadata> {
    return (await database.get<GuildEmojiMetadata>(guildId, GUILD_EMOJI_METADATA_KEY)) ?? {};
}
export async function saveGuildEmojiMetadata(guildId: string, rows: GuildEmojiMetadata): Promise<void> {
    await database.set(guildId, GUILD_EMOJI_METADATA_KEY, rows);
}
