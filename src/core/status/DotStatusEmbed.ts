// src/core/status/DotStatusEmbed.ts
import type { DotStatusSnapshot } from './DotStatusStats.js';

/**
 * dot ステータス用 embed の純粋ビルダー。
 * discord.js に依存せず、テストでは入力スナップショットに対して出力を検証できる。
 * 数値が無い項目はフィールド自体を出さない（推定値で埋めない）。
 */

export const DOT_STATUS_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export interface DotStatusEmbedField {
    name: string;
    value: string;
    inline?: boolean;
}

export interface DotStatusEmbed {
    title: string;
    description?: string;
    color: number;
    fields: DotStatusEmbedField[];
    footer: { text: string };
    timestamp?: string;
}

export interface DotStatusEmbedOptions {
    /** アニメーション用フレーム番号（2 秒ごとに 1 進む）。 */
    spinnerFrame?: number;
    /** 総稼働時間。省略時はスナップショットの uptimeMs。 */
    uptimeMs?: number;
    omitTarget?: boolean;
}

export const DOT_STATUS_IDLE_COLOR = 0x5865f2;
export const DOT_STATUS_ACTIVE_COLOR = 0x57f287;

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function seconds(ms: number): string {
    return `${numberFormat.format(ms / 1000)}秒`;
}

function rate(value: number): string {
    return `${numberFormat.format(value)} tok/s`;
}

function duration(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(totalSeconds / 86_400);
    const hours = Math.floor((totalSeconds % 86_400) / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    return [days ? `${days}日` : '', hours ? `${hours}時間` : '', `${minutes}分`].filter(Boolean).join(' ');
}

export function progressBar(percent: number, width = 10): string {
    const clamped = Math.min(100, Math.max(0, Math.floor(percent)));
    const filled = Math.floor((clamped / 100) * width);
    return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function targetLabel(active: NonNullable<DotStatusSnapshot['active']>): string | null {
    const guild = active.guildName || active.guildId;
    const channel = active.channelName || active.channelId;
    if (!guild && !channel) return null;
    if (guild && channel) return `${guild} / #${channel}`;
    return guild || `#${channel}`;
}

/** 状態スナップショットから Discord embed データを組み立てる。 */
export function buildDotStatusEmbed(snapshot: DotStatusSnapshot, options: DotStatusEmbedOptions = {}): DotStatusEmbed {
    const active = snapshot.active;
    const frame = Math.abs(Math.floor(options.spinnerFrame ?? 0)) % DOT_STATUS_SPINNER.length;
    const spinner = DOT_STATUS_SPINNER[frame];
    const fields: DotStatusEmbedField[] = [];

    const phase=active?.phase==='reading'?'会話を読んでいます':active?.phase==='thinking'?'返信を考えています':active?.phase==='lookup'?'API照会中':active?.phase==='starting'?'応答準備中':active?.phase==='input'?'入力処理中':active?.phase==='output'?'本文生成中':'生成中';
    const parallel=(snapshot.activeCount??0)>1?' · '+snapshot.activeCount+'件並列':'';
    fields.push({
        name: '状態',
        value: active ? `${phase} ${spinner}${parallel}` : '待機中 — 呼びかけを待っています',
        inline: false,
    });

    if (active) {
        const target = targetLabel(active);
        if (target && !options.omitTarget) {
            fields.push({ name: '対象', value: target, inline: true });
        }
        fields.push({
            name: '種類',
            value: active.kind === 'dot' ? '常駐Dot'
                : active.kind === 'subagent' ? 'サブエージェント' : 'スタッフAIタスク',
            inline: true,
        });
        fields.push({ name: '経過', value: seconds(active.elapsedMs), inline: true });

        if (active.prefill) {
            const prefill = active.prefill;
            const speed = prefill.tokensPerSecond !== undefined
                ? ` · ${rate(prefill.tokensPerSecond)}（実測）` : '';
            const layer = prefill.layer && prefill.done < prefill.total
                ? ` · 層 ${prefill.layer.index}/${prefill.layer.count} 処理中` : '';
            fields.push({
                name: 'Prefill',
                value: `${progressBar(prefill.percent)} ${prefill.percent}%`
                    + `（${numberFormat.format(prefill.done)} / ${numberFormat.format(prefill.total)} tok）${speed}${layer}`,
                inline: false,
            });
        }
        if (active.decodeChunksPerSecond !== null) {
            fields.push({
                name: 'デコード',
                value: `${numberFormat.format(active.decodeChunksPerSecond)} チャンク/秒（受信差分）`,
                inline: true,
            });
        }
    }

    const recent = snapshot.recent;
    if (recent.sampleCount > 0) {
        const lines: string[] = [];
        if (recent.prefillTokensPerSecond !== null) {
            lines.push(`Prefill 平均: ${rate(recent.prefillTokensPerSecond)}`);
        }
        if (recent.decodeTokensPerSecond !== null) {
            lines.push(`Decode 平均: ${rate(recent.decodeTokensPerSecond)}`);
        }
        if (recent.latencyMs !== null) {
            lines.push(`レイテンシ平均: ${seconds(recent.latencyMs)}`);
        }
        if (lines.length) {
            fields.push({
                name: `直近${recent.sampleCount}/${recent.windowSize}世代の平均`,
                value: lines.join('\n'),
                inline: false,
            });
        }
    }

    const totals = snapshot.totals;
    const totalLines: string[] = [];
    if (totals.generations > 0) {
        totalLines.push(`生成回数: ${numberFormat.format(totals.generations)}回`);
    }
    if (totals.usageSamples > 0) {
        totalLines.push(`プロンプト: ${numberFormat.format(totals.promptTokens)} tok`);
        totalLines.push(`完了: ${numberFormat.format(totals.completionTokens)} tok`);
    }
    if (totalLines.length) {
        fields.push({ name: options.omitTarget ? 'Dotの累計（Bot全体）' : '累計（dot）', value: totalLines.join('\n'), inline: false });
    }

    if (snapshot.model) {
        fields.push({ name: 'モデル', value: snapshot.model, inline: true });
    }
    fields.push({
        name: '稼働時間',
        value: duration(options.uptimeMs ?? snapshot.uptimeMs),
        inline: true,
    });

    return {
        title: '🛰️ dot ステータス',
        description: active
            ? 'Dot がリクエストを処理しています。'
            : 'Dot は待機中です。メンションや返信で呼べます。',
        color: active ? DOT_STATUS_ACTIVE_COLOR : DOT_STATUS_IDLE_COLOR,
        fields,
        footer: { text: 'dot status · 2秒間隔（待機中は60秒）で更新' },
        // 待機中は分単位に丸めて、60 秒より短い間隔で内容が変わらないようにする。
        timestamp: new Date(active ? snapshot.now : Math.floor(snapshot.now / 60_000) * 60_000).toISOString(),
    };
}
