// src/core/status/DotStatusStats.ts
import { database } from '../persistence/Database.js';
import { Logger } from '../../utils/Logger.js';

/**
 * dot 常駐AI と スタッフAIタスクの生成状況を 1 か所に集める統計モジュール。
 *
 * 数字の原則:
 * - ゲートウェイ応答の usage / timings に実測値がある場合はそれをそのまま使う。
 * - 無い場合は「受信差分」（届いた進捗・チャンクの差分）だけを表示し、
 *   トークン数や速度を推定で埋めない。不明な項目は null のまま返す。
 * - 累計（生成回数・トークン数）は Database ラッパーへ永続化する。
 */

export type DotGenerationKind = 'dot' | 'staff' | 'subagent';

export interface DotGenerationContext {
    kind: DotGenerationKind;
    activity?: 'lookup' | 'reading' | 'thinking';
    guildId?: string | null;
    guildName?: string | null;
    channelId?: string | null;
    channelName?: string | null;
    /** 実応答のモデル名が分かるまでは呼び出し側の既定モデル。 */
    model?: string | null;
}

export interface DotGenerationUsage {
    inputTokens?: number;
    outputTokens?: number;
    generatedSeconds?: number;
    /** バックエンドが prompt_n / prompt_ms を返した場合の実測 prefill 速度。 */
    prefillTokensPerSecond?: number;
    /** バックエンドが predicted_per_second を返した場合の実測デコード速度。 */
    decodeTokensPerSecond?: number;
    model?: string | null;
}

export interface DotPrefillView {
    done: number;
    total: number;
    percent: number;
    /** 直前サンプルとの差分から求めた実測速度（受信差分）。 */
    tokensPerSecond?: number;
    layer?: { index: number; count: number };
}

export interface DotActiveGenerationView {
    id: number;
    kind: DotGenerationKind;
    guildId: string | null;
    guildName: string | null;
    channelId: string | null;
    channelName: string | null;
    model: string | null;
    startedAt: number;
    elapsedMs: number;
    prefill: DotPrefillView | null;
    phase?: 'starting' | 'input' | 'output' | 'lookup' | 'reading' | 'thinking';
    /** 直近のストリーム受信速度（チャンク/秒、受信差分）。トークン数ではない。 */
    decodeChunksPerSecond: number | null;
}

export interface DotRecentAverages {
    sampleCount: number;
    windowSize: number;
    prefillTokensPerSecond: number | null;
    decodeTokensPerSecond: number | null;
    latencyMs: number | null;
}

export interface DotStatusTotals {
    generations: number;
    promptTokens: number;
    completionTokens: number;
    /** usage が取得できた世代数。0 のときトークン累計は表示しない。 */
    usageSamples: number;
}

export interface DotStatusSnapshot {
    now: number;
    active: DotActiveGenerationView | null;
    activeCount?: number;
    recent: DotRecentAverages;
    totals: DotStatusTotals;
    model: string | null;
    uptimeMs: number;
}

interface GenerationSample {
    kind: DotGenerationKind;
    guildId?: string | null;
    model?: string | null;
    prefillTokensPerSecond?: number;
    decodeTokensPerSecond?: number;
    latencyMs?: number;
}

interface StoredTotals {
    version: 1;
    generations: number;
    promptTokens: number;
    completionTokens: number;
    usageSamples: number;
    startedAt: string | null;
    updatedAt: string | null;
}

export const DOT_STATUS_WINDOW_SIZE = 20;
const DOT_STATUS_GLOBAL_KEY = 'Global/dot-status-v1';
const PERSIST_DEBOUNCE_MS = 2_000;

function emptyTotals(): StoredTotals {
    return {
        version: 1,
        generations: 0,
        promptTokens: 0,
        completionTokens: 0,
        usageSamples: 0,
        startedAt: null,
        updatedAt: null,
    };
}

function positive(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function average(values: number[]): number | null {
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

/** バックエンド timings の prompt_n / prompt_ms / prompt_per_second から実測 prefill 速度だけを取り出す。 */
export function promptTimingOf(value: unknown): { tokens?: number; elapsedMs?: number; tokensPerSecond?: number } | null {
    if (typeof value !== 'object' || value === null) return null;
    const timing = value as Record<string, unknown>;
    const tokens = nonNegativeInteger(timing.prompt_n);
    const elapsedMs = positive(timing.prompt_ms);
    const direct = positive(timing.prompt_per_second);
    const ratio = tokens !== undefined && tokens > 0 && elapsedMs !== undefined
        ? tokens / (elapsedMs / 1000) : undefined;
    const tokensPerSecond = direct ?? (ratio !== undefined && Number.isFinite(ratio) ? ratio : undefined);
    if (tokensPerSecond === undefined) return null;
    return { tokens, elapsedMs, tokensPerSecond };
}

export class DotGenerationHandle {
    private finished = false;
    private prefill: DotPrefillView | null = null;
    private prefillSampleAt: number | null = null;
    private decodeSample: { chunks: number; at: number; rate: number | null } | null = null;

    constructor(
        private readonly tracker: DotStatusTracker,
        readonly id: number,
        readonly context: DotGenerationContext,
        readonly startedAt: number,
    ) {}

    noteActivity(activity: DotGenerationContext['activity']): void { if (!this.finished) this.context.activity = activity; }

    /** 実 prefill 進捗（Strata の done/total）。速度は前回サンプルとの差分からのみ求める。 */
    notePrefill(progress: { done: number; total: number; layer?: { index: number; count: number } }, now = Date.now()): void {
        if (this.finished) return;
        const total = nonNegativeInteger(progress.total);
        const done = nonNegativeInteger(progress.done);
        if (!total || total <= 0 || done === undefined) return;
        const clamped = Math.min(done, total);
        let tokensPerSecond = this.prefill?.tokensPerSecond;
        if (this.prefill && this.prefillSampleAt !== null && clamped > this.prefill.done) {
            const deltaMs = now - this.prefillSampleAt;
            if (deltaMs >= 50) {
                tokensPerSecond = ((clamped - this.prefill.done) / deltaMs) * 1000;
            }
        }
        this.prefill = {
            done: clamped,
            total,
            percent: Math.floor((clamped / total) * 100),
            ...(tokensPerSecond !== undefined && Number.isFinite(tokensPerSecond) ? { tokensPerSecond } : {}),
            ...(progress.layer && clamped < total ? { layer: progress.layer } : {}),
        };
        this.prefillSampleAt = now;
    }

    /** ストリームで届いたテキストチャンク数。トークン数ではなく「受信差分」としてのみ使う。 */
    noteStreamChunk(now = Date.now()): void {
        if (this.finished) return;
        if (!this.decodeSample) {
            this.decodeSample = { chunks: 1, at: now, rate: null };
            return;
        }
        this.decodeSample.chunks += 1;
        const deltaMs = now - this.decodeSample.at;
        if (deltaMs >= 500) {
            this.decodeSample.rate = (this.decodeSample.chunks / deltaMs) * 1000;
            this.decodeSample.chunks = 0;
            this.decodeSample.at = now;
        }
    }

    /** 生成完了。成功時のみ窓サンプルと累計へ反映する。 */
    finish(usage: DotGenerationUsage | undefined, now = Date.now(), success = true): void {
        if (this.finished) return;
        this.finished = true;
        this.tracker.complete(this, usage, now, success);
    }

    view(now: number): DotActiveGenerationView {
        return {
            id: this.id,
            kind: this.context.kind,
            guildId: this.context.guildId ?? null,
            guildName: this.context.guildName ?? null,
            channelId: this.context.channelId ?? null,
            channelName: this.context.channelName ?? null,
            model: this.context.model ?? null,
            startedAt: this.startedAt,
            elapsedMs: Math.max(0, now - this.startedAt),
            prefill: this.prefill ? { ...this.prefill } : null,
            phase: this.context.activity??(this.decodeSample ? 'output' : this.prefill ? 'input' : 'starting'),
            decodeChunksPerSecond: this.decodeSample?.rate ?? null,
        };
    }
}

export class DotStatusTracker {
    private totals: StoredTotals = emptyTotals();
    private samples: GenerationSample[] = [];
    private active = new Map<number, DotGenerationHandle>();
    private nextId = 1;
    private lastModel: string | null = null;
    private startedAt = Date.now();
    private initialized: Promise<void> | null = null;
    private persistTimer: ReturnType<typeof setTimeout> | null = null;
    private persistTail: Promise<void> = Promise.resolve();
    private persistWarned = false;

    constructor(private readonly windowSize = DOT_STATUS_WINDOW_SIZE) {}

    /** 累計を読み込む。起動時に 1 回 await する（以降の呼び出しは同じ Promise）。 */
    initialize(): Promise<void> {
        if (!this.initialized) {
            this.startedAt = Date.now();
            this.initialized = (async () => {
                try {
                    const stored = await database.get<StoredTotals>('', DOT_STATUS_GLOBAL_KEY, null);
                    if (stored && stored.version === 1) {
                        this.totals = {
                            ...emptyTotals(),
                            generations: nonNegativeInteger(stored.generations) ?? 0,
                            promptTokens: nonNegativeInteger(stored.promptTokens) ?? 0,
                            completionTokens: nonNegativeInteger(stored.completionTokens) ?? 0,
                            usageSamples: nonNegativeInteger(stored.usageSamples) ?? 0,
                            startedAt: typeof stored.startedAt === 'string' ? stored.startedAt : null,
                            updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
                        };
                    }
                } catch (error) {
                    Logger.warn('[DotStatus] 累計の読み込みに失敗しました（0 から表示します）:', error);
                }
            })();
        }
        return this.initialized;
    }

    beginGeneration(context: DotGenerationContext, now = Date.now()): DotGenerationHandle {
        const handle = new DotGenerationHandle(this, this.nextId++, context, now);
        this.active.set(handle.id, handle);
        if (context.model) this.lastModel = context.model;
        return handle;
    }

    /** @internal DotGenerationHandle から呼ばれる。 */
    complete(handle: DotGenerationHandle, usage: DotGenerationUsage | undefined, now: number, success: boolean): void {
        this.active.delete(handle.id);
        if (!success) return;

        const outputTokens = nonNegativeInteger(usage?.outputTokens);
        const inputTokens = nonNegativeInteger(usage?.inputTokens);
        const generatedSeconds = positive(usage?.generatedSeconds);
        const prefillTokensPerSecond = positive(usage?.prefillTokensPerSecond)
            ?? handle.view(now).prefill?.tokensPerSecond;
        const decodeTokensPerSecond = positive(usage?.decodeTokensPerSecond)
            ?? (outputTokens !== undefined && generatedSeconds !== undefined
                ? outputTokens / generatedSeconds : undefined);

        this.samples.push({
            kind: handle.context.kind,
            guildId: handle.context.guildId,
            model: usage?.model ?? handle.context.model,
            ...(prefillTokensPerSecond !== undefined ? { prefillTokensPerSecond } : {}),
            ...(decodeTokensPerSecond !== undefined ? { decodeTokensPerSecond } : {}),
            latencyMs: Math.max(0, now - handle.startedAt),
        });
        if (this.samples.length > this.windowSize) {
            this.samples.splice(0, this.samples.length - this.windowSize);
        }

        // 累計は brief の定義どおり dot 生成のみ。スタッフタスクは窓平均にだけ入れる。
        if (handle.context.kind === 'dot') {
            this.totals.generations += 1;
            if (inputTokens !== undefined || outputTokens !== undefined) {
                this.totals.usageSamples += 1;
                this.totals.promptTokens += inputTokens ?? 0;
                this.totals.completionTokens += outputTokens ?? 0;
            }
            if (!this.totals.startedAt) this.totals.startedAt = new Date(this.startedAt).toISOString();
            this.totals.updatedAt = new Date(now).toISOString();
            this.schedulePersist();
        }
        if (usage?.model) this.lastModel = usage.model;
    }

    snapshot(now = Date.now(), uptimeMs = now - this.startedAt, guildId?: string): DotStatusSnapshot {
        const active = [...this.active.values()].filter(h=>!guildId||h.context.guildId===guildId);
        const activeHandle = active.sort((a,b)=>b.startedAt-a.startedAt)[0];
        const samples=guildId?this.samples.filter(s=>s.guildId===guildId):this.samples;
        const prefillValues = samples.map(sample => sample.prefillTokensPerSecond)
            .filter((value): value is number => value !== undefined);
        const decodeValues = samples.map(sample => sample.decodeTokensPerSecond)
            .filter((value): value is number => value !== undefined);
        const latencyValues = samples.map(sample => sample.latencyMs)
            .filter((value): value is number => value !== undefined);
        return {
            now,
            active: activeHandle ? activeHandle.view(now) : null,
            activeCount:active.length,
            recent: {
                sampleCount: samples.length,
                windowSize: this.windowSize,
                prefillTokensPerSecond: average(prefillValues),
                decodeTokensPerSecond: average(decodeValues),
                latencyMs: average(latencyValues),
            },
            totals: { ...this.totals },
            model: activeHandle?.context.model ?? (guildId?(samples.at(-1)?.model??null):this.lastModel),
            uptimeMs: Math.max(0, uptimeMs),
        };
    }

    /** テスト用: 累計の書き込み待ちを確定させる。 */
    async flush(): Promise<void> {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
            this.enqueuePersist();
        }
        await this.persistTail;
    }

    /** テスト用: 読み込み済みの状態を捨てて次の initialize で DB から読み直す。 */
    resetForTests(): void {
        this.totals = emptyTotals();
        this.samples = [];
        this.active.clear();
        this.nextId = 1;
        this.lastModel = null;
        this.startedAt = Date.now();
        this.initialized = null;
    }

    private schedulePersist(): void {
        if (this.persistTimer) return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            this.enqueuePersist();
        }, PERSIST_DEBOUNCE_MS);
        this.persistTimer.unref?.();
    }

    private enqueuePersist(): void {
        const snapshot = { ...this.totals };
        this.persistTail = this.persistTail
            .catch(() => undefined)
            .then(async () => {
                try {
                    await database.set('', DOT_STATUS_GLOBAL_KEY, snapshot);
                } catch (error) {
                    if (!this.persistWarned) {
                        this.persistWarned = true;
                        Logger.warn('[DotStatus] 累計の保存に失敗しました:', error);
                    }
                }
            });
    }
}

/** プロセス全体の唯一の統計インスタンス。 */
export const dotStatusStats = new DotStatusTracker();
