import type { DotStatusEmbed } from './DotStatusEmbed.js';

export const A8_HEALTH_URL = 'http://100.69.76.52:8180/health';
export const A8_LOG_GUILD = '890315487962095637';
export const A8_STATUS_POLL_MS = 5_000;

/** Missing = migrate from the old log destination; null = explicitly disabled. */
export function a8StatusChannel(settings: {a8StatusChannelId?: unknown; logChannelId?: unknown} | null): string | null {
    const value = settings?.a8StatusChannelId === undefined ? settings?.logChannelId : settings.a8StatusChannelId;
    return typeof value === 'string' && /^[1-9]\d{16,19}$/u.test(value) ? value : null;
}

const nf = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });

function obj(v: unknown): Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
function n(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : undefined;
}
function safeName(v: unknown): string | undefined {
    if (typeof v !== 'string') return;
    return /^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,95}$/u.test(v) ? v : undefined;
}
function value(v: unknown, unit = ''): string {
    const x = n(v);
    return x === undefined ? '未取得' : nf.format(x) + unit;
}
function ratio(used: unknown, limit: unknown, unit = ''): string {
    return `${value(used)} / ${value(limit, unit)}`;
}
function rate(x: unknown) { return value(x, ' tok/s'); }

export interface A8DashboardSample {
    embed: DotStatusEmbed;
    active: boolean;
    key: string;
}
export function buildA8InferenceStatus(raw: unknown, checkedAt: number): A8DashboardSample {
    const root = obj(raw), live = obj(root.live), native = obj(live.native);
    const totals = obj(root.totals), kv = obj(root.cache), hw = obj(root.hardware);
    const ready = root.status === 'ok' && root.loaded === true;
    const starting = root.status === 'ok' && root.loaded === false;
    const available = ready || starting;
    const running = n(live.running) ?? n(native.active_slots);
    const waiting = n(live.queued) ?? n(live.waiting);
    const active = ready && ((running ?? 0) > 0 || (waiting ?? 0) > 0 || live.state === 'running' || live.state === 'busy');
    const state = !available ? '取得不可' : starting ? '読み込み中'
        : active ? ((running ?? 0) === 0 && (waiting ?? 0) > 0 ? 'キュー待ち' : '推論中')
            : (live.state === 'idle' || running === 0 ? '待機中' : '接続済み');
    const fields: DotStatusEmbed['fields'] = [];
    const add = (name: string, val: string, inline = false) => fields.push({name,value:val,inline});
    if (available) {
        add('モデル', safeName(root.model) ?? '未取得', true);
        add('動作状況', `稼働 ${ratio(running, n(live.parallel) ?? n(native.slots_capacity), ' 枠')} · 待ち ${value(waiting, ' 件')}\n文脈上限 ${value(root.max_context, ' tok')}`, true);
        if (active) {
            const phase = live.phase === 'prefill' ? '入力処理' : live.phase === 'decode' ? '出力生成' : '処理中';
            add('現在の推論', `${phase} · 入力 ${ratio(live.prompt_read, live.prompt_total, ' tok')} · 出力 ${value(live.generated, ' tok')}\nPrefill ${rate(n(native.prefill_aggregate_tok_s) ?? n(live.prefill_tok_s_mean))} · Decode ${rate(n(native.decode_aggregate_tok_s) ?? n(live.tok_s))}`);
        }
        if (n(totals.requests) !== undefined || n(totals.avg_prefill_tok_s) !== undefined || n(totals.avg_decode_tok_s) !== undefined)
            add('起動後の実績', `${value(totals.requests, ' 件')} · 平均 Prefill ${rate(totals.avg_prefill_tok_s)} / Decode ${rate(totals.avg_decode_tok_s)}`);
        if (n(kv.token_hit_rate_pct) !== undefined || n(kv.prefix_vram_mib) !== undefined || n(kv.prefix_nvme_mib) !== undefined)
            add('KV / Prefix キャッシュ', `再利用率：入力トークン ${value(kv.token_hit_rate_pct, '%')} · リクエスト ${value(kv.request_hit_rate_pct, '%')}\nVRAM ${ratio(kv.prefix_vram_mib, kv.prefix_vram_limit_mib, ' MiB')} · NVMe ${ratio(kv.prefix_nvme_mib, kv.prefix_nvme_limit_mib, ' MiB')}`);
        if (safeName(hw.gpu_name) || n(hw.gpu_mem_used_mib) !== undefined)
            add('GPU', `${safeName(hw.gpu_name) ?? 'GPU'} · ${value(hw.gpu_util_pct, '%')} · ${value(hw.gpu_temp_c, '°C')} · ${value(hw.gpu_power_w, ' W')}\nVRAM ${ratio(hw.gpu_mem_used_mib, hw.gpu_mem_total_mib, ' MiB')}`, true);
        if (n(hw.cpu_pct) !== undefined || n(hw.ram_used_mib) !== undefined)
            add('CPU / RAM', `CPU ${value(hw.cpu_pct, '%')}\nRAM ${ratio(hw.ram_used_mib, hw.ram_total_mib, ' MiB')}`, true);
    }
    // Do not expose raw upstream content, addresses, auth, request IDs or prompts.
    return {
        active,
        key: `${state}:${safeName(root.model) ?? ''}:${n(totals.requests) ?? ''}`,
        embed: {
            title: 'A8 · AI推論ステータス',
            description: available ? `**${state}**` : '**取得不可** · A8の稼働状況を確認できません。次回更新で再試行します。',
            color: !available ? 0xed4245 : active ? 0x57f287 : 0x5865f2,
            fields,
            footer: {text:'A8 / Strata ・取得時点の状態'},
            timestamp: new Date(active ? checkedAt : Math.floor(checkedAt / 60_000) * 60_000).toISOString(),
        },
    };
}

export async function pollA8InferenceStatus(now: number, get: typeof fetch = fetch): Promise<A8DashboardSample> {
    try {
        const res = await get(A8_HEALTH_URL, {redirect:'error',signal:AbortSignal.timeout(1800)});
        if (!res.ok || !res.body) throw new Error('Health unavailable');
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for (;;) {
            const {done,value} = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > 64 * 1024) { void reader.cancel().catch(() => {}); throw new Error('Oversize health response'); }
            chunks.push(value);
        }
        return buildA8InferenceStatus(JSON.parse(Buffer.concat(chunks).toString('utf8')), now);
    } catch {
        return buildA8InferenceStatus(null, now);
    }
}
