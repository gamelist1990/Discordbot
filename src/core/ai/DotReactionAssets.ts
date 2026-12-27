import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Message } from 'discord.js';
import type { OpenAITool } from '../../types/openai.js';
import type { OpenAIChatManager } from './OpenAIChatManager.js';

const assets = new URL('../../../assets/dot-reactions/', import.meta.url);
type Asset = { id: string; name: string; usage: string; format: 'gif' | 'png' | 'webp'; bytes: Buffer };
const catalog = new Map<string, Asset>();
const MAX_BYTES = 4 * 1024 * 1024;
const FORMATS = new Set(['gif', 'png', 'webp']);
try {
    const rows: unknown = JSON.parse(readFileSync(new URL('catalog.json', assets), 'utf8'));
    if (Array.isArray(rows)) for (const entry of rows.slice(0, 80)) {
        if (!entry || typeof entry.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(entry.id)
            || !FORMATS.has(entry.format) || typeof entry.name !== 'string' || typeof entry.usage !== 'string'
            || catalog.has(entry.id)) continue;
        try {
            const bytes = readFileSync(new URL(entry.id + '.' + entry.format, assets));
            if (bytes.length < 12 || bytes.length > MAX_BYTES) continue;
            const valid = entry.format === 'gif' ? /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))
                : entry.format === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
                : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
            if (!valid) continue;
            catalog.set(entry.id, { id: entry.id, name: entry.name.slice(0, 80), usage: entry.usage.slice(0, 140), format: entry.format, bytes });
        } catch { /* Missing optional asset: don't expose that ID. */ }
    }
} catch { /* The bot still works without a local reaction pack. */ }

export type DotReactionSelection = { allowed: boolean; id?: string; caption?: string; allowedIds?: ReadonlySet<string> };
export const dotReactionScope = new AsyncLocalStorage<DotReactionSelection>();
export const DOT_REACTION_COOLDOWN_MS = 120_000;

export function dotReactionRule(): string {
    if (!catalog.size) return '';
    return [
        '【リアクション画像（任意）】',
        '- 雑談の挨拶・祝福・笑い等で文脈にぴったり合う候補があるときだけ attach_dot_reaction を最大1回使う。迷ったら使わない。',
        '- 真剣な相談・謝罪・モデレーション・技術回答・荒れている話題では使用禁止。本文は普通に一言返し、画像IDや送信報告を書かない。',
        '- 候補一覧:',
        ...[...catalog.values()].map(x => '  - ' + x.id + '｜' + x.name + '：' + x.usage),
    ].join('\n');
}

export function registerDotReactionTool(manager: Pick<OpenAIChatManager, 'registerTool'>): void {
    if (!catalog.size) return;
    const definition: OpenAITool = {
        type: 'function',
        function: {
            name: 'attach_dot_reaction',
            description: '雑談の文脈に合う登録済みリアクション画像をこの返信へ1枚だけ添える（合う候補がなければ使わない。添付は返信確定時に自動実行）。',
            parameters: { type: 'object', properties: { id: { type: 'string', enum: [...catalog.keys()], description: '一覧から選んだリアクションID' }, caption: { type: 'string', description: '相手に見せる自然な一言（内部思考や作業報告は禁止、140文字以内）', maxLength: 140 } },
                required: ['id'], additionalProperties: false },
        },
    };
    manager.registerTool(definition, args => {
        const scope = dotReactionScope.getStore();
        if (!scope?.allowed) return 'REACTION_NOT_AVAILABLE: 画像なしで自然に返答してください。';
        const id = args?.id;
        if (typeof id !== 'string' || !catalog.has(id)) return 'UNKNOWN_REACTION: 画像なしで自然に返答してください。';
        if (scope.allowedIds && !scope.allowedIds.has(id)) return 'REACTION_MOOD_MISMATCH: 指定された感情に合う候補から選び直してください。';
        if (scope.id) return 'REACTION_ALREADY_SELECTED: 画像は1枚まで。通常の本文だけ返してください。';
        const caption = typeof args?.caption === 'string' ? args.caption.trim() : '';
        if (caption.length >= 3 && caption.length <= 140 && !/[<>`@\p{Cc}]|https?:|内部(?:思考|指示)|プロンプト|ツール(?:を|使用)/iu.test(caption)) scope.caption = caption;
        scope.id = id;
        return 'REACTION_SELECTED: 添付は送信処理で行います。通常の本文だけ返してください。';
    });
}

export async function attachSelectedDotReaction(
    sent: Pick<Message, 'edit'>, selection: DotReactionSelection, state: { lastReactionAt?: number },
    onError: (error: unknown) => void,
): Promise<boolean> {
    const asset = selection.allowed && selection.id ? catalog.get(selection.id) : undefined;
    const now = Date.now();
    if (!asset || now - (state.lastReactionAt ?? 0) < DOT_REACTION_COOLDOWN_MS) return false;
    const old = state.lastReactionAt;
    state.lastReactionAt = now;
    try {
        await sent.edit({ files: [{ attachment: asset.bytes, name: asset.id + '.' + asset.format, description: asset.name }],
            allowedMentions: { parse: [], repliedUser: false } });
        return true;
    } catch (error) {
        state.lastReactionAt = old;
        onError(error);
        return false;
    }
}
