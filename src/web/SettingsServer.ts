import { createSystemManagementRoutes } from './routes/system-management.js';
import { createEmojiManagerRoutes } from './routes/staff/emojis.js';
import { createStaffAIRoutes } from './routes/staff/ai.js';
import { createServerBuilderRoutes } from './routes/staff/serverBuilder.js';
// MaxListenersExceededWarning を非表示にする
process.on('warning', (warning) => {
    if (warning.name === 'MaxListenersExceededWarning') return;
    console.warn(warning);
});
console.log('SettingsServer.ts loaded');
import express, { Express, Request, Response } from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import cors from 'cors';
import config from '../config.js';
import { browserSecurityHeaders, browserMutationGuard, configuredOrigins, spaContentSecurityPolicy } from './middleware/browserSecurity.js';
import { Logger } from '../utils/Logger.js';
import { BotClient } from '../core/platform/BotClient.js';
import { SessionService } from './services/SessionService.js';
import { ProfileService } from './services/ProfileService.js';
import { createStatusRoutes, createSessionRoutes, createSettingsRoutes, createStaffRoutes, createAuthRoutes, createUserRoutes, createModRoutes, createRolePresetRoutes, createRankRoutes, createWebRankRoutes, createPublicRankRoutes, createGameRankingRoutes, createAntiCheatRoutes, createCorePanelRoutes, createTodoRoutes, createJoinLogRoutes, createWebAuthPageRoutes, createWebAuthApiRoutes } from './routes/index.js';
import { createGuildRoutes } from './routes/guild.js';
import { createLibraryRoutes } from './routes/library.js';
import { createProfileController } from './controllers/ProfileController.js';
import { setupWebSocketServer } from './routes/websocket.js';
import { previewHandler } from './preview/PreviewController.js';
// 開発時に Vite dev server へプロキシするためのミドルウェア（optional）
import { statsManagerSingleton } from '../core/stats/StatsManager.js';
import { database } from '../core/persistence/Database.js';
// config.json を読み込む

// 型定義を型として再エクスポート（実行時には存在しないため type を使用）

/**
 * 設定画面用Webサーバー（モジュール構造）
 * 
 * アーキテクチャ:
 * - routes/: ルート定義
 * - controllers/: ビジネスロジック
 * - middleware/: 認証・検証
 * - services/: セッション管理
 * - types/: 型定義
 */
export class SettingsServer {
    private app: Express;
    private port: number;
    private sessionService: SessionService;
    private profileService: ProfileService;
    private botClient: BotClient;
    private server: any;

    constructor(botClient: any, port: number = 3000) {
        this.app = express();
        // Disable ETag generation for API responses to avoid 304 cached responses
        this.app.disable('etag');
        this.port = port;
        this.sessionService = new SessionService(botClient);
        this.profileService = new ProfileService(database);
        this.botClient = botClient;

        this.setupMiddleware();
        this.setupRoutes();
        // Initialize StatsManager if bot client is available and has a valid Discord client
        try {
            if (this.botClient.client && typeof this.botClient.client.on === 'function') {
                statsManagerSingleton.init(this.botClient.client);
            }
        } catch (e) {
            Logger.warn('Failed to init StatsManager:', e);
        }

    }

    /**
     * ミドルウェアの設定
     */
    private setupMiddleware(): void {
        this.app.use(browserSecurityHeaders);
        const allowedOrigins = configuredOrigins([config.BASE_URL, config.WEB_BASE_URL]);
        this.app.use(cors({
            credentials: true,
            origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin))
        }));
        this.app.use('/api', browserMutationGuard(allowedOrigins));
        // AntiCheat can contain a sizeable custom word-rule list. Keep a
        // bounded, explicit limit instead of Express' small 100 KB default.
        this.app.use(express.json({ limit: '1mb' }));

        // Cookie parser (簡易実装)
        this.app.use((req, res, next) => {
            req.cookies = {};
            const cookieHeader = req.headers.cookie;
            if (cookieHeader) {
                cookieHeader.split(';').forEach(cookie => {
                    const [name, value] = cookie.trim().split('=');
                    req.cookies[name] = value;
                });
            }

            // res.cookie() ヘルパーを追加
            res.cookie = function (name: string, value: string, options: any = {}) {
                let cookie = `${name}=${value}`;

                if (options.maxAge) {
                    cookie += `; Max-Age=${Math.floor(options.maxAge / 1000)}`;
                }
                if (options.httpOnly) {
                    cookie += '; HttpOnly';
                }
                if (options.secure) {
                    cookie += '; Secure';
                }
                if (options.sameSite) {
                    cookie += `; SameSite=${options.sameSite}`;
                }
                if (options.path) {
                    cookie += `; Path=${options.path}`;
                } else {
                    cookie += '; Path=/';
                }

                res.setHeader('Set-Cookie', cookie);
                return res;
            };

            // res.clearCookie() ヘルパーを追加
            res.clearCookie = function (name: string) {
                res.setHeader('Set-Cookie', `${name}=; Path=/; Max-Age=0`);
                return res;
            };

            next();
        });
    }

    /**
     * ルートの設定（モジュール化）
     */
    private setupRoutes(): void {
        const sessions = this.sessionService.getSessions();

        // APIルートをモジュールから読み込み（静的ファイルより先に定義）
        this.app.use('/api', createStatusRoutes(this.botClient));
        this.app.use('/api', createSessionRoutes(sessions, this.botClient));
        this.app.use('/api', createSettingsRoutes(sessions, this.botClient));
        this.app.use('/api/library', createLibraryRoutes(sessions, this.botClient));
        this.app.use('/api/staff', createStaffRoutes(sessions, this.botClient));
        this.app.use('/api/staff/ai', createStaffAIRoutes(sessions, this.botClient));
        this.app.use('/api/staff/server-builder', createServerBuilderRoutes(sessions, this.botClient));
        this.app.use('/api/staff/emoji-manager', createEmojiManagerRoutes(sessions, this.botClient));
        this.app.use('/api/system-management', createSystemManagementRoutes(sessions));
        this.app.use('/api/staff', createRolePresetRoutes(sessions, this.botClient));
        this.app.use('/api/staff/rankmanager', createRankRoutes(sessions, this.botClient));
        this.app.use('/api/rank', createPublicRankRoutes(sessions, this.botClient));
        this.app.use('/api/rank', createWebRankRoutes(sessions, this.botClient));
        this.app.use('/api/game-rankings', createGameRankingRoutes(sessions, this.botClient.client));
        this.app.use('/api/auth', createAuthRoutes(sessions, this.botClient));
        this.app.use('/api/user', createUserRoutes(sessions, this.botClient, this.profileService));
        this.app.use('/api/user/profile', createProfileController(sessions, this.profileService));
        this.app.use('/api/guilds', createModRoutes(sessions, this.botClient));
        this.app.use('/api', createGuildRoutes(sessions, this.botClient));
        this.app.use('/api/staff/anticheat', createAntiCheatRoutes(sessions, this.botClient));
        this.app.use('/api/staff/corepanel', createCorePanelRoutes(sessions, this.botClient));
        this.app.use('/api/staff/todo', createTodoRoutes(sessions, this.botClient));
        this.app.use('/api/staff/join-log', createJoinLogRoutes(sessions, this.botClient));

        // Public WebAuth page + submit endpoint. The page is intentionally not
        // part of the staff SPA and validates its one-time token per request.
        this.app.use('/webauth', createWebAuthPageRoutes());
        this.app.use('/api/webauth', createWebAuthApiRoutes());

    // Temporary debug route to inspect StatsManager buffer
        this.app.get('/__debug/stats-buffer', (_req, res) => {
            try {
                const s = statsManagerSingleton.instance as any;
                if (!s) return res.status(200).json({ buffer: null });
                const buf: Record<string, Record<string, any>> = {};
                for (const [g, m] of s['buffer'].entries()) {
                    buf[g] = {};
                    for (const [u, c] of m.entries()) {
                        buf[g][u] = c;
                    }
                }
                res.json({ buffer: buf });
            } catch (e) {
                res.status(500).json({ error: 'debug failed' });
            }
        });

        // Debug helper: create a test session and set cookie (only when explicitly enabled)
        this.app.get('/__debug/create-session', (req: Request, res: Response) => {
            try {
                if (process.env.WEB_DEBUG_BYPASS_AUTH !== '1') {
                    return res.status(403).json({ error: 'debug session not enabled' });
                }

                const guildId = (req.query.guildId as string) || 'debug-guild';
                const userId = (req.query.userId as string) || 'debug-user';
                const token = this.sessionService.createSession(guildId, userId);

                // Set session cookie
                res.cookie('sessionId', token, {
                    httpOnly: true,
                    maxAge: 30 * 60 * 1000,
                    sameSite: 'lax'
                });

                res.json({ success: true, sessionId: token, userId, guildId });
            } catch (e) {
                console.error('Failed to create debug session:', e);
                res.status(500).json({ error: 'failed' });
            }
        });

    // Generic preview handler (mount before static files so crawlers see OG meta)
    this.app.get(/^\/preview\/.*$/, previewHandler as any);

        // The SPA uses external module scripts; user-authored inline scripts,
        // event handlers, plugins and base-URL overrides are never executable.
        this.app.use(spaContentSecurityPolicy);

        // 静的ファイルの配信
        this.app.use(express.static(join(__dirname, '..', '..', 'dist', 'web')));

        // SPAのフォールバック（GETかつ/apiで始まらないリクエストに対してindex.htmlを返す）
        // path-to-regexp のバージョン差による '*' パースエラーを回避するため、
        // 明示的にメソッドとパスをチェックするミドルウェアを使います。
        this.app.use((req: Request, res: Response, next) => {
            // DEBUG: ブラウザから来たリクエストのURL（クエリ含む）をログ出力して、
            // クライアントが送った query string がサーバに届いているか確認する
            // 一時的なログなので調査完了後は削除してOK
            Logger.info(`[SPA Fallback] incoming request: ${req.originalUrl}`);
            // APIルートは次へ
            if (req.path.startsWith('/api')) return next();

            // GETのみをSPAフォールバックとして扱う
            if (req.method !== 'GET') return next();

            const indexPath = join(__dirname, '..', '..', 'dist', 'web', 'index.html');
            res.sendFile(indexPath, (err) => {
                if (err) next(err);
            });
        });

        // Return JSON for body-parser failures so the settings UI can display
        // a useful message instead of the generic HTTP status text.
        this.app.use((error: any, _req: Request, res: Response, next: (error?: any) => void) => {
            if (error?.type === 'entity.too.large') {
                res.status(413).json({ error: '設定データが大きすぎます（上限 1 MB）。ルール数や文字数を減らしてください。' });
                return;
            }
            next(error);
        });

    }

    /**
     * サーバーの起動
     */
    public async start(): Promise<void> {
        console.log('SettingsServer.start called');
        return new Promise((resolve) => {
            // 明示的に 0.0.0.0 にバインドして外部からアクセス可能にする
            this.server = this.app.listen(this.port, '0.0.0.0', () => {
                Logger.info(`Webサーバーをポート ${this.port} で起動しました (bound to 0.0.0.0)`);
                
                // WebSocketサーバーをセットアップ
                try {
                    setupWebSocketServer(this.server, this.sessionService.getSessions());
                    Logger.info('WebSocketサーバーを起動しました');
                } catch (error) {
                    Logger.error('WebSocketサーバーの起動に失敗しました:', error);
                }
                
                resolve();
            });
        });
    }

    /**
     * サーバーの停止
     */
    public async stop(): Promise<void> {
        return new Promise((resolve) => {
            if (this.server) {
                this.server.close(() => {
                    Logger.info('設定サーバーを停止しました');
                    resolve();
                });
            } else {
                resolve();
            }
        });
    }

    /**
     * セッションの作成（後方互換性のため）
     */
    public createSession(guildId: string, userId: string): string {
        return this.sessionService.createSession(guildId, userId);
    }
}
