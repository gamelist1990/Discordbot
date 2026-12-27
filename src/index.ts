import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Client } from 'discord.js';
import { BotClient } from './core/platform/BotClient.js';
import { EventHandler } from './core/platform/EventHandler.js';
import { CommandLoader } from './core/commands/CommandLoader.js';
import { Logger } from './utils/Logger.js';
// 互換性のため global.Logger にエクスポートされた Logger を設定
(global as any).Logger = Logger;
import { SettingsServer } from './web/SettingsServer.js';
import { statusManager } from './utils/StatusManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_FILE_PATH = path.join(path.dirname(__dirname), 'config.json');

interface Config {
    token?: string;
}

let botClient: BotClient | null = null;
let settingsServer: SettingsServer | null = null;
let stopStaffAIScheduler: (() => Promise<void>) | null = null;
let guild890315487962095637Integration: {
    initialize(client: Client): Promise<void>;
    destroy(): Promise<void>;
} | null = null;


/**
 * 設定ファイルを読み込む
 */
async function loadConfig(): Promise<Config> {
    try {
        Logger.debug(`CONFIG_FILE_PATH = ${CONFIG_FILE_PATH}`);
        const data = await fs.readFile(CONFIG_FILE_PATH, 'utf-8');
        Logger.debug(`config.json length=${data.length}`);
        if (!data) {
            Logger.error(`設定ファイルが空です: ${CONFIG_FILE_PATH}`);
            return {};
        }

        // remove UTF-8 BOM if present
        const stripBOM = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
        const cleaned = stripBOM(data).trim();

        // Try plain JSON parse first
        try {
            return JSON.parse(cleaned);
        } catch (errPlain) {
            // Fallback: remove JS-style comments (/* */ and //)
            const uncommented = cleaned.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').trim();
            try {
                return JSON.parse(uncommented);
            } catch (errComments) {
                // Mask token before logging snippet to avoid leaking secrets
                const masked = cleaned.replace(/("token"\s*:\s*")([^"]+)(")/i, '$1<masked>$3');
                Logger.error('設定ファイルの JSON 解析に失敗しました。先頭スニペット（token はマスク済み）:');
                Logger.error(masked.slice(0, 400));
                Logger.error(String(errComments));
                return {};
            }
        }
    } catch (error) {
        Logger.error('設定ファイルの読み込みに失敗しました:', error);
        return {};
    }
}

/**
 * メイン処理
 */
async function main() {
    try {
        Logger.info('🚀 Discord Bot を起動しています...');

        // StatusManager を初期化
        await statusManager.initialize();

        // 設定ファイルを読み込む
        const config = await loadConfig();

        if (!config.token) {
            Logger.error('❌ エラー: config.json に有効な token が設定されていません。');
            process.exit(1);
        }

        // Bot クライアントを初期化
        botClient = new BotClient(config.token);

        // Bot にログイン（クライアントIDを取得するため）
        await botClient.login();

        // データベースを初期化
        await botClient.initializeDatabase();
        const { startStaffAIScheduler } = await import('./core/ai/StaffAIScheduler.js');
        stopStaffAIScheduler = startStaffAIScheduler(botClient.client);

        Logger.info(`📊 現在のサーバー数: ${botClient.getGuildCount()}/${botClient.getMaxGuilds()}`);
        // Daily memory runs on a low-frequency timer without blocking commands.
        const { startStaffAIMemoryScheduler } = await import('./core/ai/StaffAIMemory.js');
        startStaffAIMemoryScheduler(() => botClient?.client.guilds.cache.map(guild => guild.id) || []);

        // コマンドローダーを初期化
        const commandLoader = new CommandLoader(botClient);
        await commandLoader.loadAll();

        // イベントハンドラーを登録
        const eventHandler = new EventHandler(botClient);
        eventHandler.setRegistry(commandLoader.getRegistry());
        eventHandler.registerAll();

        // RankManager を初期化
        const { rankManager } = await import('./core/ranking/RankManager.js');
        rankManager.setClient(botClient.client);
        Logger.info('📊 RankManager を初期化しました');

        // Bot起動時にすべてのパネルタイマーを復元
        await rankManager.restorePanelUpdateTimers();

        // StatsManager を初期化
        const { statsManagerSingleton } = await import('./core/stats/StatsManager.js');
        statsManagerSingleton.init(botClient.client);
        Logger.info('📊 StatsManager を初期化しました');

        // AntiCheatManager を初期化
        const { antiCheatManager } = await import('./core/anticheat/AntiCheatManager.js');
        antiCheatManager.setClient(botClient.client);
        Logger.info('🛡️ AntiCheatManager を初期化しました');

        // AntiNuke（破壊行為の検知・即時BAN・自己防衛）
        const { antiNukeManager } = await import('./core/anticheat/AntiNukeManager.js');
        antiNukeManager.setClient(botClient.client);
        Logger.info('🛡️ AntiNukeManager を初期化しました');

        // AntiNuke スナップショット / 復元（AN2）
        const { snapshotManager } = await import('./core/anticheat/SnapshotManager.js');
        snapshotManager.setClient(botClient.client);
        Logger.info('🗂️ SnapshotManager を初期化しました');

        const { coreFeatureManager } = await import('./core/corepanel/CoreFeatureManager.js');
        coreFeatureManager.setClient(botClient.client);
        Logger.info('🧩 CoreFeatureManager を初期化しました');

        // すべてのサーバーにコマンドをデプロイ
        Logger.info('🚀 全サーバーにコマンドをデプロイします...');
        await botClient.deployCommandsToAllGuilds();

        // 未登録コマンドのクリーンアップ
        Logger.info('🧹 未登録コマンドのクリーンアップを実行します...');
        await botClient.cleanupUnregisteredCommands();

        // Bot を準備完了にマーク
        await statusManager.markReady(botClient.getGuildCount());

        // ギルド専用サンドボックス（Staff AI の sandbox_exec）用の egress proxy。
        // 起動失敗は Bot 本体を止めない（sandbox_exec 側で必要時に再試行される）。
        try {
            const { ensureEgressProxy } = await import('./core/sandbox/EgressProxy.js');
            const proxy = await ensureEgressProxy();
            const { describeSandboxRunner } = await import('./core/sandbox/SandboxRunner.js');
            Logger.info(`🛡️ サンドボックス egress proxy: ${proxy.url}（runner: ${describeSandboxRunner()}）`);
        } catch (error) {
            Logger.warn('[Sandbox] egress proxy を起動できませんでした（Botは継続します）:', error);
        }

        // Skills registry: seed the example skill only when the data dir has none.
        try {
            const { seedExampleSkillIfEmpty } = await import('./core/agents/SkillsRegistry.js');
            if (await seedExampleSkillIfEmpty()) {
                Logger.info('🧠 スキル例（manga-recommendation）を Database/skills へシードしました');
            }
        } catch (error) {
            Logger.warn('[Skills] スキルのシードに失敗しました（Botは継続します）:', error);
        }

        // Guild 専用連携を起動
        const integrationModule = await import('./integrations/guild890315487962095637/index.js');
        guild890315487962095637Integration = integrationModule.guild890315487962095637Integration;
        await guild890315487962095637Integration.initialize(botClient.client);

        // Staff AI dotモードの常駐参加（dotモードONの間だけ会話に混ざる）
        try {

            let excludedChannelIds: string[] = [];
            try {
                const loader = await import('./integrations/guild890315487962095637/Loader.js');
                if (loader.CHAT_AI_CHANNEL_ENABLED && loader.CHAT_AI_CHANNEL_ID) {
                    excludedChannelIds = [loader.CHAT_AI_CHANNEL_ID];
                }
            } catch { /* 連携側の定数が読めなくても常駐dotは継続する */ }
            if (process.env.DOT_RESIDENT_LEGACY === '1') {
                const legacy = await import('./core/ai/StaffAIDotAmbient.js');
                legacy.initializeStaffAIDotAmbient(botClient.client, { excludedChannelIds });
            } else {
                const resident = await import('./core/ai/DiscordResidentDot.js');
                resident.initializeDiscordResidentDot(botClient.client, { excludedChannelIds });
            }
        } catch (error) {
            Logger.warn('[DotAmbient] 初期化に失敗しました（Botは継続します）:', error);
        }

        // dot ステータスダッシュボード（設定チャンネルに1メッセージを維持）
        try {
            const { dotStatusStats } = await import('./core/status/DotStatusStats.js');
            await dotStatusStats.initialize();
            const { startDotStatusDashboard } = await import('./core/status/DotStatusDashboard.js');
            startDotStatusDashboard(botClient.client as any);
        } catch (error) {
            Logger.warn('[DotStatus] 初期化に失敗しました（Botは継続します）:', error);
        }

        // 出来事の長期記憶の初期構築（通常は無効: 必要な場合のみ PEX_ENABLE_EPISODE_BACKFILL=true で有効化）
        if (process.env.PEX_ENABLE_EPISODE_BACKFILL === 'true') {
            try {
                const episodeBackfill = await import('./core/ai/GuildEpisodeBackfill.js');
                episodeBackfill.startGuildEpisodeBackfill(botClient.client);
            } catch (error) {
                Logger.warn('[EpisodeBackfill] 初期化に失敗しました（Botは継続します）:', error);
            }
        }

        // 設定サーバーを起動
        Logger.info('🌐 設定サーバーを起動します...');
        settingsServer = new SettingsServer(botClient, 3000);
        await settingsServer.start();

        // SettingsServer を client に注入（コマンドから参照できるようにする）
        (botClient.client as any).settingsServer = settingsServer;

        Logger.success('✅ Bot が正常に起動しました！');
        Logger.info('💡 新しいサーバーに追加すると、自動的にコマンドがデプロイされます。');
        Logger.info(`⚠️ サーバー上限: ${botClient.getMaxGuilds()} (現在: ${botClient.getGuildCount()})`);
        try {
            // Prefer WEB_BASE_URL from config if available
            const cfg = await import('./config.js');
            Logger.info(`🌐 Web ダッシュボード: ${cfg.default.WEB_BASE_URL || cfg.default.BASE_URL}`);
        } catch {
            Logger.info(`🌐 Web ダッシュボード: http://localhost:3000`);
        }
    } catch (error) {
        Logger.error('起動エラー:', error);
        process.exit(1);
    }
}

/**
 * エラーハンドラー
 */
process.on('unhandledRejection', (error) => {
    Logger.error('未処理の Promise 拒否:', error);
});

process.on('uncaughtException', (error) => {
    Logger.error('未処理の例外:', error);
    process.exit(1);
});

/**
 * 終了処理
 */
process.on('SIGINT', async () => {
    await shutdown();
});

process.on('SIGTERM', async () => {
    await shutdown();
});

// アプリケーションを起動
main();

async function shutdown(): Promise<void> {
    Logger.info('\n🛑 終了処理を開始します...');

    if (stopStaffAIScheduler) await stopStaffAIScheduler();

    try {
        const { a8InferenceDashboard, dotStatusDashboard } = await import('./core/status/DotStatusDashboard.js');
        a8InferenceDashboard.stop();
        dotStatusDashboard.stop();
        const { dotStatusStats } = await import('./core/status/DotStatusStats.js');
        await dotStatusStats.flush();
    } catch { /* 初期化前に終了した場合は何もしない */ }

    try {
        const { stopEgressProxy } = await import('./core/sandbox/EgressProxy.js');
        await stopEgressProxy();
    } catch { /* プロキシ未起動なら何もしない */ }

    if (guild890315487962095637Integration) {
        await guild890315487962095637Integration.destroy();
    }
    if (statusManager) {
        await statusManager.cleanup();
    }
    if (settingsServer) {
        await settingsServer.stop();
    }
    if (botClient) {
        await botClient.destroy();
    }

    process.exit(0);
}
