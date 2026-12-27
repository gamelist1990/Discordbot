import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Logger } from './utils/Logger.js';
import { fillMissingConfig } from './utils/configDefaults.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const GEMMA_MODEL = 'gemma-4-E4B-it';
/** @deprecated Backward-compatible alias for the generation model. */
export const ORNITH_MODEL = GEMMA_MODEL;
/** @deprecated Kept for source compatibility; new generation default is Gemma. */
export const QWEN_MODEL = ORNITH_MODEL;
export const LFM3_MODEL = 'lfm3';

export interface AppConfig {
    token?: string;
    DISCORD_CLIENT_SECRET?: string;
    BASE_URL?: string;
    NODE_ENV?: string;
    DEBUG?: string;
    brave?: string;
    WEB_BASE_URL?: string;
    owner?: string[];
    /** WebAuth (web fingerprint authentication) key material. Prefer env. */
    webAuth?: {
        hmacSecret?: string;
        encryptionKey?: string;
    };
    openai?: {
        apiKey: string;
        apiEndpoint: string;
        defaultModel: string;
        proxyEndpoints?: string[];
        rateLimitMaxWaitMs?: number;
    };
    pexAi?: {
        webSearchEndpoint?: string;
        endpoint: string;
        model: string;
        channelModel?: string;
        dotModel?: string;
        contentSafetyModel?: string;
        contentSafetyEndpoint?: string;
        modelAliases?: Record<string, string[]>;
        fallbackModel: string;
        steps?: Array<{
            model: string;
            level: 0 | 1 | 2 | 3;
        }>;
        statefulResponses: boolean;
        responseJsonFormat: boolean;
        visionModel: string;
        apiKey: string;
        level: 0 | 1 | 2 | 3;
    };
}

const configPath = path.resolve(__dirname, '..', 'config.json');

let raw: Partial<AppConfig> = {};
try {
    let data = fs.readFileSync(configPath, 'utf8');
    // remove UTF-8 BOM if present
    if (data.charCodeAt(0) === 0xfeff) data = data.slice(1);
    // also trim whitespace
    const cleaned = data.trim();
    raw = JSON.parse(cleaned) as Partial<AppConfig>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('config.json must contain an object');
    }
} catch (err) {
    // config.json がないか不正な場合は起動を停止する（env からのフォールバックは禁止）
    try {
        const exists = fs.existsSync(configPath);
        Logger.error(`[Config] Failed to read/parse config.json at ${configPath}. exists=${exists}. error=${String(err)}`);
    } catch (e) {
        Logger.error(`[Config] Failed to read config.json and cannot stat path: ${String(e)}. error=${String(err)}`);
    }
    Logger.error('[Config] config.json is required. Please create a valid config.json (you can copy env.example). Exiting.');
    process.exit(1);
}

const configuredContentSafetyModel = raw.pexAi?.contentSafetyModel?.trim();
// Retired decision-model names ('jev', 'jeff-base') now resolve to LFM3.
const isLegacyDecisionModel = (model: string | undefined): boolean =>
    ['jev', 'jeff-base'].includes(model?.trim().toLowerCase() ?? '');
const contentSafetyModel = !configuredContentSafetyModel || isLegacyDecisionModel(configuredContentSafetyModel)
    ? LFM3_MODEL
    : configuredContentSafetyModel;
const migrateModel = (model: string | undefined) => model?.replace(/^(?:qwopus-coder|qwen3\.6-35b-a3b-strata|ornith-1\.5-35b-a3b-strata)$/i, GEMMA_MODEL);
const configuredPexModel = migrateModel(raw.pexAi?.model?.trim());
const configuredChannelModel = migrateModel(raw.pexAi?.channelModel?.trim());
const pexModel = isLegacyDecisionModel(configuredPexModel) ? ORNITH_MODEL : configuredPexModel || ORNITH_MODEL;
const channelModel = isLegacyDecisionModel(configuredChannelModel)
    ? pexModel
    : configuredChannelModel || pexModel;
const hasJeffGenerationStep = raw.pexAi?.steps?.some(step => isLegacyDecisionModel(step?.model));

export const config: Required<AppConfig> = {
    token: raw.token || '',
    DISCORD_CLIENT_SECRET: raw.DISCORD_CLIENT_SECRET || '',
    BASE_URL: raw.BASE_URL || 'http://localhost:3000',
    NODE_ENV: raw.NODE_ENV || 'development',
    DEBUG: raw.DEBUG || 'false',
    brave: raw.brave || '',
    WEB_BASE_URL: raw.WEB_BASE_URL || raw.BASE_URL || 'http://localhost:3000',
    owner: raw.owner || [],
    webAuth: {
        hmacSecret: raw.webAuth?.hmacSecret || '',
        encryptionKey: raw.webAuth?.encryptionKey || '',
    },
    openai: {
        apiKey: raw.openai?.apiKey || '',
        apiEndpoint: raw.openai?.apiEndpoint || '',
        defaultModel: migrateModel(raw.openai?.defaultModel) || ORNITH_MODEL,
        proxyEndpoints: Array.isArray(raw.openai?.proxyEndpoints)
            ? raw.openai?.proxyEndpoints.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            : [],
        rateLimitMaxWaitMs: typeof raw.openai?.rateLimitMaxWaitMs === 'number' && Number.isFinite(raw.openai.rateLimitMaxWaitMs)
            ? Math.max(15_000, Math.round(raw.openai.rateLimitMaxWaitMs))
            : 3 * 60 * 1000,
    },
    pexAi: {
        endpoint: raw.pexAi?.endpoint || 'http://api.pexserver.com:9000/v1',
        webSearchEndpoint: raw.pexAi?.webSearchEndpoint || 'http://api.pexserver.com:9000/v1',
        model: pexModel,
        dotModel: migrateModel(raw.pexAi?.dotModel?.trim()) || pexModel,
        channelModel,
        contentSafetyModel,
        contentSafetyEndpoint: raw.pexAi?.contentSafetyEndpoint?.trim() || raw.pexAi?.endpoint || 'http://api.pexserver.com:9000/v1',
        modelAliases: Object.fromEntries(Object.entries(raw.pexAi?.modelAliases ?? {})
            .filter(([, aliases]) => Array.isArray(aliases))
            .map(([model, aliases]) => [model.trim(), aliases.filter(alias => typeof alias === 'string')
                .map(alias => alias.trim()).filter(Boolean)])),
        fallbackModel: migrateModel(raw.pexAi?.fallbackModel) || '',
        steps: Array.isArray(raw.pexAi?.steps)
            ? raw.pexAi.steps
                .filter(step =>
                    step
                    && typeof step.model === 'string'
                    && step.model.trim().length > 0
                    && [0, 1, 2, 3].includes(step.level),
                )
                .map(step => ({
                    model: isLegacyDecisionModel(step.model) ? channelModel : migrateModel(step.model.trim())!,
                    level: step.level,
                }))
            : [],
        statefulResponses: raw.pexAi?.statefulResponses === true,
        responseJsonFormat: raw.pexAi?.responseJsonFormat === true,
        visionModel: raw.pexAi?.visionModel?.trim() || '',
        apiKey: raw.pexAi?.apiKey || '',
        level: raw.pexAi?.level === 0
            || raw.pexAi?.level === 1
            || raw.pexAi?.level === 2
            || raw.pexAi?.level === 3
            ? raw.pexAi.level
            : 1,
    },
};

if (isLegacyDecisionModel(configuredContentSafetyModel)) {
    Logger.warn(`[Config] pexAi.contentSafetyModel "${configuredContentSafetyModel}" is a retired name; using "${LFM3_MODEL}".`);
}
if (isLegacyDecisionModel(configuredPexModel) || isLegacyDecisionModel(configuredChannelModel) || hasJeffGenerationStep) {
    Logger.warn(`[Config] A retired decision model was set as a generation model; using configured generation defaults (${pexModel}, ${channelModel}).`);
}

// Updating the application also migrates an older host's local config on startup.
// Never replace explicit settings or log credentials.
const migration = fillMissingConfig(raw as Record<string, unknown>, config as unknown as Record<string, unknown>);
if (migration.added.length > 0) {
    const temporaryPath = `${configPath}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(temporaryPath, `${JSON.stringify(migration.value, null, 4)}\n`, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporaryPath, configPath);
        Logger.info(`[Config] Added missing defaults: ${migration.added.join(', ')}`);
    } catch (err) {
        Logger.warn(`[Config] Could not save missing defaults; runtime defaults remain active. error=${String(err)}`);
    } finally {
        try { fs.unlinkSync(temporaryPath); } catch { /* already renamed or never created */ }
    }
}

export default config;

/**
 * Check if a given userId is listed as an owner in config
 */
export function isOwner(userId: string): boolean {
    try {
        return Array.isArray(config.owner) && config.owner.includes(userId);
    } catch (e) {
        return false;
    }
}

