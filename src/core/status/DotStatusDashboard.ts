// src/core/status/DotStatusDashboard.ts
import { database } from '../persistence/Database.js';
import { Logger } from '../../utils/Logger.js';
import { dotStatusStats, type DotStatusSnapshot } from './DotStatusStats.js';
import { a8StatusChannel, A8_LOG_GUILD, A8_STATUS_POLL_MS, pollA8InferenceStatus } from './A8InferenceStatus.js';
import { buildDotStatusEmbed, DOT_STATUS_SPINNER, type DotStatusEmbed } from './DotStatusEmbed.js';

/**
 * dot ステータスチャンネルのダッシュボード。
 *
 * - 設定チャンネルごとに 1 メッセージだけを投稿・編集する。
 * - 生成中は約 2 秒間隔でスピナーと prefill バーを進める。
 * - 待機中は 60 秒間隔、または状態が変わったときだけ編集する。
 * - 内容が前回と同じなら編集しない。
 * - チャンネル削除・権限喪失では更新を止め、ログは 1 回だけ出す。
 */

export const DOT_STATUS_TICK_MS = 2_000;
export const DOT_STATUS_IDLE_REFRESH_MS = 60_000;
export const DOT_STATUS_MIN_EDIT_MS = 2_000;
export const DOT_STATUS_PRESENCE_THROTTLE_MS = 15_000;
const DASHBOARD_STATE_VERSION = 1;

interface DashboardChannel {
    id: string;
    send(payload: unknown): Promise<{ id: string }>;
    messages: { edit(messageId: string, payload: unknown): Promise<unknown> };
}
interface DashboardGuild {
    id: string;
    name?: string;
    channels: {
        cache: Map<string, unknown>;
        fetch(id: string): Promise<unknown>;
    };
}
interface DashboardUser { setPresence(data: unknown): unknown }
export interface DashboardClientLike {
    guilds: { cache: Map<string, DashboardGuild> };
    user?: DashboardUser | null;
}

interface StoredDashboard {
    version: number;
    channelId: string;
    messageId: string;
    updatedAt: string;
}

interface GuildDashboardState {
    loaded: boolean;
    channelId: string | null;
    messageId: string | null;
    lastPayload: string | null;
    lastEditAt: number;
    lastGenerating: boolean | null;
    lastTotalsKey: string | null;
    broken: boolean;
    failureLogged: boolean;
    settingsWarned: boolean;
    repostAttempts: number;
    lastTransientLogAt: number;
}

function newState(): GuildDashboardState {
    return {
        loaded: false,
        channelId: null,
        messageId: null,
        lastPayload: null,
        lastEditAt: 0,
        lastGenerating: null,
        lastTotalsKey: null,
        broken: false,
        failureLogged: false,
        settingsWarned: false,
        repostAttempts: 0,
        lastTransientLogAt: 0,
    };
}

function errorCode(error: unknown): number | null {
    const code = (error as { code?: unknown })?.code;
    return typeof code === 'number' ? code : null;
}

/** 削除済みメッセージ（再投稿で回復できる）か。 */
function isUnknownMessage(error: unknown): boolean {
    return errorCode(error) === 10008;
}

/** チャンネル消失・権限喪失など、再試行しても直らない失敗か。 */
function isPermanentChannelFailure(error: unknown): boolean {
    return [10003, 50001, 50013, 50035].includes(errorCode(error) ?? 0);
}

function isTextChannel(channel: unknown): channel is DashboardChannel {
    return typeof channel === 'object' && channel !== null
        && typeof (channel as DashboardChannel).send === 'function'
        && typeof (channel as DashboardChannel).messages?.edit === 'function';
}

function dashboardStateKey(guildId: string, a8: boolean): string {
    return `Guild/${guildId}/${a8 ? 'a8-inference-dashboard' : 'dot-status-dashboard'}`;
}

export class DotStatusDashboard {
    private readonly states = new Map<string, GuildDashboardState>();
    private spinnerFrame = 0;
    private timer: ReturnType<typeof setInterval> | null = null;
    private ticking = false;
    private lastPresenceKey: string | null = null;
    private lastPresenceAt = 0;

    constructor(
        private client: DashboardClientLike,
        private readonly stats: typeof dotStatusStats = dotStatusStats,
        private readonly a8 = false,
        private readonly pollA8 = pollA8InferenceStatus,
    ) {}

    setClient(client: DashboardClientLike): void {
        this.client = client;
    }

    start(): void {
        if (this.timer) return;
        if (!this.a8) void this.stats.initialize();
        void this.tick();
        this.timer = setInterval(() => { void this.tick(); }, this.a8 ? A8_STATUS_POLL_MS : DOT_STATUS_TICK_MS);
        this.timer.unref?.();
        Logger.info(this.a8 ? '[DotStatus] A8推論ダッシュボードを開始しました' : '[DotStatus] ダッシュボードを開始しました');
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** 1 回分の更新。重なった tick はスキップし、例外は外へ出さない。 */
    async tick(now = Date.now()): Promise<void> {
        if (this.ticking) return;
        this.ticking = true;
        try {
            if (this.a8) {
                // Only the owner-approved PEX guild receives shared hardware data.
                const guild = this.client.guilds.cache.get(A8_LOG_GUILD);
                if (guild) {
                    const sample = await this.pollA8(now);
                    await this.updateGuild(guild,sample.embed,JSON.stringify(sample.embed),
                        sample.active,sample.key,now);
                }
                return;
            }
            const snapshot = this.stats.snapshot(now);
            const frame=this.spinnerFrame;
            this.spinnerFrame=(this.spinnerFrame+1)%DOT_STATUS_SPINNER.length;
            await Promise.all([...this.client.guilds.cache.values()].map(guild=>{
                const scoped=this.stats.snapshot(now,undefined,guild.id);
                const embed=buildDotStatusEmbed(scoped,{spinnerFrame:frame,omitTarget:true});
                const total=scoped.totals;
                const totalsKey=[total.generations,total.promptTokens,total.completionTokens].join(':');
                return this.updateGuild(guild,embed,JSON.stringify(embed),scoped.active!==null,totalsKey,now).catch(error=>{
                    Logger.debug('[DotStatus] guild update failed:',error);
                });
            }));
            this.updatePresence(snapshot, now);
        } catch (error) {
            Logger.debug('[DotStatus] tick failed:', error);
        } finally {
            this.ticking = false;
        }
    }

    private stateOf(guildId: string): GuildDashboardState {
        let state = this.states.get(guildId);
        if (!state) {
            state = newState();
            this.states.set(guildId, state);
        }
        return state;
    }

    private async loadStoredState(guildId: string, state: GuildDashboardState): Promise<void> {
        if (state.loaded) return;
        state.loaded = true;
        try {
            const stored = await database.get<StoredDashboard>(guildId, dashboardStateKey(guildId, this.a8), null);
            if (stored && stored.version === DASHBOARD_STATE_VERSION
                && typeof stored.channelId === 'string' && typeof stored.messageId === 'string') {
                state.channelId = stored.channelId;
                state.messageId = stored.messageId;
            }
        } catch (error) {
            Logger.debug('[DotStatus] 保存済みメッセージIDの読み込みに失敗:', error);
        }
    }

    private async channelOf(guildId: string, state: GuildDashboardState): Promise<string | null> {
        try {
            const settings = await database.get<{ dotStatusChannelId?: unknown; logChannelId?: unknown; a8StatusChannelId?: unknown }>(
                guildId, `Guild/${guildId}/anticheat`, null);
            const value = this.a8 ? a8StatusChannel(settings) : settings?.dotStatusChannelId;
            return typeof value === 'string' && value.trim() ? value.trim() : null;
        } catch (error) {
            if (!state.settingsWarned) {
                state.settingsWarned = true;
                Logger.warn(`[DotStatus] guild=${guildId}: 設定の読み込みに失敗しました。次回の tick で再試行します`, error);
            }
            return null;
        }
    }

    private async updateGuild(
        guild: DashboardGuild,
        embed: DotStatusEmbed,
        serialized: string,
        generating: boolean,
        totalsKey: string,
        now: number,
    ): Promise<void> {
        const state = this.stateOf(guild.id);
        await this.loadStoredState(guild.id, state);

        const channelId = await this.channelOf(guild.id, state);
        if (this.a8 && state.channelId && state.messageId && state.channelId !== channelId) {
            // Retire the old card so it cannot be mistaken for current telemetry.
            const previous = state.messageId;
            const old = guild.channels.cache.get(state.channelId) ?? await guild.channels.fetch(state.channelId).catch(() => null);
            if (isTextChannel(old)) await old.messages.edit(previous,{
                embeds:[{title:'A8 · AI推論ステータス',description:'このチャンネルでの表示は終了しました。',color:0x747f8d}],
                allowedMentions:{parse:[]},
            }).catch(()=>{});
            await database.set(guild.id,dashboardStateKey(guild.id,true),null).catch(()=>{});
        }
        if (!channelId) {
            // 設定が外れたら、次に設定されたチャンネルへ新規投稿できるよう状態を戻す。
            state.channelId = null;
            state.messageId = null;
            state.lastPayload = null;
            state.lastEditAt = 0;
            state.lastGenerating = null;
            state.lastTotalsKey = null;
            state.broken = false;
            state.failureLogged = false;
            state.repostAttempts = 0;
            return;
        }

        if (state.channelId !== channelId) {
            state.channelId = channelId;
            state.messageId = null;
            state.lastPayload = null;
            state.lastEditAt = 0;
            state.lastGenerating = null;
            state.lastTotalsKey = null;
            state.broken = false;
            state.failureLogged = false;
            state.repostAttempts = 0;
        }
        if (state.broken) return;

        const stateChanged=state.lastGenerating!==generating||state.lastTotalsKey!==totalsKey;
        const elapsed = now - state.lastEditAt;
        if (generating) {
            if (elapsed < DOT_STATUS_MIN_EDIT_MS && !stateChanged) return;
        } else if (!stateChanged && elapsed < DOT_STATUS_IDLE_REFRESH_MS) {
            return;
        }
        if (state.lastPayload === serialized && state.messageId) return;

        let channel = guild.channels.cache.get(channelId) as DashboardChannel | undefined;
        if (!isTextChannel(channel)) {
            channel = (await guild.channels.fetch(channelId).catch(() => null)) as DashboardChannel | undefined;
        }
        if (!isTextChannel(channel)) {
            this.markBroken(state, guild.id, channelId, 'チャンネルを取得できません（削除または権限不足）');
            return;
        }

        const payload = { embeds: [embed], allowedMentions: { parse: [] as [] } };
        if (!state.messageId) {
            if (!await this.post(channel, state, guild.id, payload, now)) return;
        } else if (!await this.edit(channel, state, guild.id, payload, now)) {
            return;
        }

        state.lastPayload = serialized;
        state.lastEditAt = now;
        state.lastGenerating = generating;
        state.lastTotalsKey = totalsKey;
    }

    private async post(
        channel: DashboardChannel,
        state: GuildDashboardState,
        guildId: string,
        payload: unknown,
        now: number,
    ): Promise<boolean> {
        try {
            const message = await channel.send(payload);
            if (!message?.id) throw new Error('message id missing');
            state.messageId = message.id;
            state.repostAttempts = 0;
            await this.persist(guildId, channel.id, message.id, now);
            return true;
        } catch (error) {
            if (isPermanentChannelFailure(error)) {
                this.markBroken(state, guildId, channel.id, 'ダッシュボードの投稿に失敗（権限不足）');
            } else {
                this.logTransient(state, now, '[DotStatus] send failed; retrying next tick:', error);
            }
            return false;
        }
    }

    private async edit(
        channel: DashboardChannel,
        state: GuildDashboardState,
        guildId: string,
        payload: unknown,
        now: number,
    ): Promise<boolean> {
        try {
            await channel.messages.edit(state.messageId!, payload);
            state.repostAttempts = 0;
            return true;
        } catch (error) {
            if (isUnknownMessage(error)) {
                // 削除されたダッシュボードは 1 回だけ投稿し直す。直後も消えるなら諦める。
                if (state.repostAttempts >= 1) {
                    this.markBroken(state, guildId, channel.id, '投稿し直したダッシュボードも編集できません');
                    return false;
                }
                state.repostAttempts += 1;
                state.messageId = null;
                return this.post(channel, state, guildId, payload, now);
            }
            if (isPermanentChannelFailure(error)) {
                this.markBroken(state, guildId, channel.id, 'ダッシュボードの編集に失敗（権限不足）');
            } else {
                this.logTransient(state, now, '[DotStatus] edit failed; retrying next tick:', error);
            }
            return false;
        }
    }

    private async persist(guildId: string, channelId: string, messageId: string, now: number): Promise<void> {
        const stored: StoredDashboard = {
            version: DASHBOARD_STATE_VERSION,
            channelId,
            messageId,
            updatedAt: new Date(now).toISOString(),
        };
        try {
            await database.set(guildId, dashboardStateKey(guildId, this.a8), stored);
        } catch (error) {
            Logger.debug('[DotStatus] メッセージIDの保存に失敗:', error);
        }
    }

    private markBroken(state: GuildDashboardState, guildId: string, channelId: string, reason: string): void {
        state.broken = true;
        if (state.failureLogged) return;
        state.failureLogged = true;
        Logger.warn(`[DotStatus] guild=${guildId} channel=${channelId}: ${reason}。設定が変わるまで更新を停止します`);
    }

    /** 一時的な失敗は 1 分に 1 回だけ記録する（毎 tick のログ洪水を避ける）。 */
    private logTransient(state: GuildDashboardState, now: number, message: string, error: unknown): void {
        if (now - state.lastTransientLogAt < 60_000) return;
        state.lastTransientLogAt = now;
        Logger.warn(message, error);
    }

    private updatePresence(snapshot: DotStatusSnapshot, now: number): void {
        const user = this.client.user;
        if (!user || typeof user.setPresence !== 'function') return;
        const key = snapshot.active?.phase ?? (snapshot.active ? 'generating' : 'idle');
        if (key === this.lastPresenceKey) return;
        if (now - this.lastPresenceAt < DOT_STATUS_PRESENCE_THROTTLE_MS) return;
        const text = key==='reading'?'会話を読んでいます · Dot'
            : key==='thinking'?'返信を考えています · Dot'
            : snapshot.active ? `生成中${snapshot.active.decodeChunksPerSecond !== null
                ? ` · ${Math.round(snapshot.active.decodeChunksPerSecond)} チャンク/秒` : ''}`
            : '待機中 · Dot';
        try {
            user.setPresence({ activities: [{ name: text, type: 3 }], status: 'online' });
            this.lastPresenceKey = key;
            this.lastPresenceAt = now;
        } catch (error) {
            Logger.debug('[DotStatus] presence update failed:', error);
        }
    }
}

export const dotStatusDashboard = new DotStatusDashboard(
    // 実 Client は構造的に DashboardClientLike を満たす。実行時に discord.js を
    // import しないよう、型だけを局所化している。
    { guilds: { cache: new Map() } },
);

export const a8InferenceDashboard = new DotStatusDashboard({ guilds: { cache: new Map() } }, dotStatusStats, true);

/** Bot クライアントを注入してダッシュボードを起動する。 */
export function startDotStatusDashboard(client: DashboardClientLike): void {
    dotStatusDashboard.setClient(client);
    dotStatusDashboard.start();
    a8InferenceDashboard.setClient(client);
    a8InferenceDashboard.start();
}
