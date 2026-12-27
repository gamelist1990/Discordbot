// src/commands/staff/subcommands/StaffAIDotMode.ts
import { database } from '../../../core/persistence/Database.js';

/** 旧グローバル設定の保存先（互換および PEX鯖の自動引き継ぎ用）。 */
export const STAFF_AI_SETTINGS_SCOPE = 'global';
export const STAFF_AI_DOT_MODE_KEY = 'staffAiDotMode';
/** 旧グローバル設定で ON だったメインギルド（未設定時のみ旧グローバル値を引き継ぐ）。 */
export const LEGACY_DEFAULT_DOT_GUILD = '890315487962095637';

export function guildDotModeKey(guildId: string): string {
    return `Guild/${guildId}/${STAFF_AI_DOT_MODE_KEY}`;
}

export type StaffAISettingsParse =
    | { kind: 'set'; value: boolean }
    | { kind: 'status' }
    | { kind: 'invalid' };

/**
 * `/staff ai settings` の入力を解釈する。
 * 対応形式: "mode dot true" / "mode dot false" / "mode dot"（状態確認）。
 */
export function parseStaffAISettings(input: string): StaffAISettingsParse {
    const normalized = input.trim().toLowerCase().replace(/\s+/g, ' ');
    if (normalized === 'mode dot') return { kind: 'status' };
    if (normalized === 'mode dot true') return { kind: 'set', value: true };
    if (normalized === 'mode dot false') return { kind: 'set', value: false };
    return { kind: 'invalid' };
}

/**
 * dotモードが有効か（ギルド単位）。
 * - guildId 指定時: ギルド設定を参照。未設定かつ PEX鯖（LEGACY_DEFAULT_DOT_GUILD）の場合のみ旧グローバル値を引き継ぐ。他ギルドはデフォルト OFF。
 * - guildId 未指定時: 後方互換のため旧グローバル値を参照。
 * 読み取りに失敗した場合は安全側（無効）に倒す。
 */
export async function getStaffAIDotMode(guildId?: string | null): Promise<boolean> {
    try {
        const gid = typeof guildId === 'string' ? guildId.trim() : '';
        if (gid) {
            const perGuild = await database.get<boolean | null>(gid, guildDotModeKey(gid), null);
            if (typeof perGuild === 'boolean') return perGuild;
            if (gid === LEGACY_DEFAULT_DOT_GUILD) {
                return (await database.get<boolean>(STAFF_AI_SETTINGS_SCOPE, STAFF_AI_DOT_MODE_KEY, false)) === true;
            }
            return false;
        }
        return (await database.get<boolean>(STAFF_AI_SETTINGS_SCOPE, STAFF_AI_DOT_MODE_KEY, false)) === true;
    } catch (error) {
        console.warn('[StaffAI] dotモード設定の読み取りに失敗:', error);
        return false;
    }
}

export async function setStaffAIDotMode(value: boolean, guildId?: string | null): Promise<void> {
    const gid = typeof guildId === 'string' ? guildId.trim() : '';
    if (gid) {
        await database.set(gid, guildDotModeKey(gid), value);
        return;
    }
    await database.set(STAFF_AI_SETTINGS_SCOPE, STAFF_AI_DOT_MODE_KEY, value);
}
