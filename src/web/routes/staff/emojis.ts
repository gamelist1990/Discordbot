import { randomUUID } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import { PermissionFlagsBits, type Guild, type GuildEmoji } from 'discord.js';
import sharp from 'sharp';
import type { BotClient } from '../../../core/platform/BotClient.js';
import { cleanEmojiMetadata, readGuildEmojiMetadata, saveGuildEmojiMetadata } from '../../../core/ai/GuildEmojiMetadata.js';
import { config } from '../../../config.js';
import type { SettingsSession } from '../../types/index.js';
import { verifyAuth } from '../../middleware/auth.js';
import { refreshSessionGuildPermissionLevel } from '../../middleware/liveGuildAccess.js';

export const isEmojiName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9_]{2,32}$/i.test(name);
const snowflake = (id: unknown): id is string => typeof id === 'string' && /^\d{17,20}$/.test(id);
export const EMOJI_BATCH_LIMIT = 12;
export const EMOJI_UPLOAD_LIMIT = 6 * 1024 * 1024;
const DISCORD_IMAGE_LIMIT = 256 * 1024;
const TIMEOUT = 10 * 60_000;
class InputError extends Error { constructor(message: string, public status = 400) { super(message); } }
type Image = { bytes: Buffer; type: 'image/png' | 'image/gif' };
type EmojiTarget = { id: string; name: string; roles: string[] };
type Operation = { kind: 'create' | 'update' | 'replace' | 'delete'; target?: EmojiTarget; name?: string;
    label: string; usage: string; image?: Image; imageId?: string };
type Scoped<T> = { userId: string; guildId: string; expires: number; data: T };
const expirySweep = <T>(map: Map<string, Scoped<T>>, now: number) => {
    for (const [id, entry] of map) if (entry.expires <= now) map.delete(id);
};
const targetOf = (emoji: GuildEmoji): EmojiTarget => ({
    id: emoji.id, name: emoji.name ?? '', roles: [...emoji.roles.cache.keys()].sort(),
});
export async function prepareEmojiImage(bytes: Buffer): Promise<Image> {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > EMOJI_UPLOAD_LIMIT)
        throw new InputError('画像は1枚6 MB以下にしてください。');
    try {
        const src = () => sharp(bytes, { animated: true, limitInputPixels: 32_000_000, failOn: 'error' });
        const info = await src().metadata();
        if (!info.format || !['png','jpeg','gif','webp'].includes(info.format)
            || !info.width || !info.height || (info.pages ?? 1) > 160)
            throw new InputError('PNG・JPEG・GIF・WebPの画像（アニメ160コマ以下）を選んでください。');
        const moving = (info.pages ?? 1) > 1;
        if (moving && info.format === 'gif' && bytes.length <= DISCORD_IMAGE_LIMIT
            && info.width <= 128 && (info.pageHeight ?? info.height) <= 128)
            return { bytes: await src().gif().toBuffer().then(normalized => normalized.length <= DISCORD_IMAGE_LIMIT ? normalized : bytes), type: 'image/gif' };
        if (!moving) {
            const normalized = await src().rotate().resize(128,128,{fit:'inside',withoutEnlargement:true}).png().toBuffer();
            if (normalized.length <= DISCORD_IMAGE_LIMIT) return { bytes: normalized, type: 'image/png' };
        } else for (const [size, colours] of [[128,128],[96,64],[64,32]] as const) {
            const normalized = await src().resize(size,size,{fit:'inside',withoutEnlargement:true}).gif({colours}).toBuffer();
            if (normalized.length <= DISCORD_IMAGE_LIMIT) return { bytes: normalized, type: 'image/gif' };
        }
        throw new InputError('Discordの上限256 KiBに収まらない画像です。短くするか小さい画像を選んでください。');
    } catch (err) {
        if (err instanceof InputError) throw err;
        throw new InputError('画像を読み込めません。PNG・JPEG・GIF・WebPの正常な画像を選んでください。');
    }
}

function safeError(error: unknown): string {
    if (error instanceof InputError) return error.message;
    const code = (error as {code?:unknown})?.code;
    if (code === 30008 || code === 30018) return '絵文字枠が不足しています。画像の置換には空きが1枠必要です。';
    if (code === 50013) return 'Discordの絵文字管理権限がありません。';
    if (code === 10014) return '絵文字が他の操作で変更・削除されました。一覧を更新してください。';
    return 'Discordまたは保存処理でエラーが発生しました。一覧を更新して状態を確認してください。';
}

export function sanitizeSuggestedEmojiName(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.normalize('NFKC').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
    return cleaned.length >= 2 ? cleaned : '';
}

export type EmojiSuggestInput = { key: string; dataUrl: string; currentName?: string };
export type EmojiSuggestOutput = { key: string; name: string; label: string; usage: string };

const SUBMIT_EMOJI_SUGGESTIONS_TOOL = {
    type: 'function',
    function: {
        name: 'submit_emoji_suggestions',
        description: '各絵文字画像に対して提案するDiscord名（ID）・日本語名・使いどころをまとめて確定する。',
        parameters: {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            key: { type: 'string', description: '入力で指定された対象keyをそのまま返す' },
                            name: { type: 'string', description: '英小文字・数字・アンダースコアのみ 2〜24文字（例: venti_drunk, mona_smug, paimon_eat）' },
                            label: { type: 'string', description: '日本語で簡潔な名前（2〜20文字。キャラ名が分かれば含める）' },
                            usage: { type: 'string', description: 'どんな感情や場面で使うか（10〜80文字）' },
                        },
                        required: ['key', 'name', 'label', 'usage'],
                        additionalProperties: false,
                    },
                },
            },
            required: ['items'],
            additionalProperties: false,
        },
    },
};

export async function suggestEmojiMetadataBatch(
    inputs: EmojiSuggestInput[],
): Promise<EmojiSuggestOutput[]> {
    const endpoint = (config.pexAi.endpoint || '').replace(/\/+$/, '');
    const model = config.pexAi.visionModel || config.pexAi.model;
    if (!endpoint || !model) throw new InputError('AI推論サーバーが設定されていません。', 503);
    if (!inputs.length || inputs.length > EMOJI_BATCH_LIMIT) {
        throw new InputError(`一度に1〜${EMOJI_BATCH_LIMIT}件を指定してください。`);
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.pexAi.apiKey) headers.Authorization = `Bearer ${config.pexAi.apiKey}`;

    const intro = [
        `添付された${inputs.length}枚のDiscordカスタム絵文字画像をまとめて見て、全件分のDiscord名（name）・日本語名（label）・使いどころ（usage）を決定し、必ず submit_emoji_suggestions ツールを1回呼び出してください。`,
        'ルール:',
        '- キャラ認識: 複数枚が同じ作品（例: 原神のウェンティ、モナ、パイモン、タルタリヤ、クレー等）のスタンプ群である場合も踏まえ、髪型・服装・画風・現在のDiscord名ヒントからキャラや表情を丁寧に判断する。不明な場合は見た目と表情で自然に命名する。',
        '- name: 英小文字・数字・アンダースコアのみ 2〜24文字のスネークケース。全件で重複しない直感的なIDにする（例: venti_laugh, mona_smug, paimon_eat）。',
        '- label: 日本語で簡潔な名前（2〜20文字）。キャラ名が分かれば含める。',
        '- usage: どんな感情や場面で使うか簡潔に（10〜80文字）。',
        `- items配列には入力された全${inputs.length}件の key を漏れなく含めること。`,
    ].join('\n');

    const content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
        { type: 'text', text: intro },
    ];
    for (let i = 0; i < inputs.length; i++) {
        const item = inputs[i];
        content.push({
            type: 'text',
            text: `#${i + 1} key=${item.key}${item.currentName ? ` (現在のDiscord名: ${item.currentName})` : ' (新規画像)'}`,
        });
        content.push({ type: 'image_url', image_url: { url: item.dataUrl } });
    }

    const res = await fetch(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(180_000),
        body: JSON.stringify({
            model,
            temperature: 1.0,
            max_tokens: 8192,
            reasoning_effort: 'low',
            tools: [SUBMIT_EMOJI_SUGGESTIONS_TOOL],
            tool_choice: { type: 'function', function: { name: 'submit_emoji_suggestions' } },
            messages: [{ role: 'user', content }],
        }),
    });
    if (!res.ok) throw new InputError(`AI提案に失敗しました（HTTP ${res.status}）。`, 502);

    const body = await res.json() as {
        choices?: {
            message?: {
                content?: string;
                tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
            };
        }[];
    };
    const msg = body.choices?.[0]?.message;
    const matchedCall = msg?.tool_calls?.find(tc => tc.function?.name === 'submit_emoji_suggestions') ?? msg?.tool_calls?.[0];
    const toolArgs: unknown = matchedCall?.function?.arguments;

    const repairBrokenJson = (input: string): string => input
        .replace(/"(key|name|label|usage)"\s*:\s*(?!["\[{\d\s-]|(?:true|false|null)\b)([^\s",}\]\r\n][^",}\]\r\n]*)"/gu, '"$1":"$2"')
        .replace(/,\s*([}\]])/gu, '$1');

    const tryParseJson = (input: string): unknown => {
        const cleaned = input.trim()
            .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1')
            .replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/iu, '$1')
            .trim();
        if (!cleaned) return null;
        for (const candidate of [cleaned, repairBrokenJson(cleaned)]) {
            try { return JSON.parse(candidate); } catch { /* fall through */ }
            const firstObj = candidate.indexOf('{');
            const lastObj = candidate.lastIndexOf('}');
            const firstArr = candidate.indexOf('[');
            const lastArr = candidate.lastIndexOf(']');
            const slices: string[] = [];
            if (firstArr >= 0 && lastArr > firstArr) slices.push(candidate.slice(firstArr, lastArr + 1));
            if (firstObj >= 0 && lastObj > firstObj) slices.push(candidate.slice(firstObj, lastObj + 1));
            for (const sl of slices) {
                try { return JSON.parse(sl); } catch { /* fall through */ }
            }
        }
        return null;
    };

    const salvageItemsFromText = (text: string): Array<Record<string, unknown>> => {
        const out: Array<Record<string, unknown>> = [];
        const blocks = text.match(/\{[^{}]*"key"\s*:\s*"?[^",}]+?[^{}]*\}/gu) ?? [];
        for (const block of blocks) {
            const repaired = repairBrokenJson(block);
            try {
                const obj = JSON.parse(repaired) as Record<string, unknown>;
                if (obj && typeof obj.key === 'string') { out.push(obj); continue; }
            } catch { /* fallback to field regex */ }
            const grab = (field: string): string => {
                const re = new RegExp(`"${field}"\\s*:\\s*"?([^"}\\]\\r\\n]*?)"?\\s*(?=,\\s*"(?:key|name|label|usage)"|})`, 'u');
                const m = repaired.match(re);
                return m ? m[1].trim() : '';
            };
            const key = grab('key');
            if (key) out.push({ key, name: grab('name'), label: grab('label'), usage: grab('usage') });
        }
        return out;
    };

    const extractItems = (val: unknown, depth = 0): Array<Record<string, unknown>> => {
        if (depth > 4 || val == null) return [];
        if (Array.isArray(val)) return val.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object');
        if (typeof val === 'string') {
            const parsed = tryParseJson(val);
            if (parsed !== null && parsed !== val) {
                const fromParsed = extractItems(parsed, depth + 1);
                if (fromParsed.length) return fromParsed;
            }
            return salvageItemsFromText(val);
        }
        if (typeof val === 'object') {
            const rec = val as Record<string, unknown>;
            if (rec.items !== undefined) {
                const fromItems = extractItems(rec.items, depth + 1);
                if (fromItems.length) return fromItems;
            }
            if (rec.arguments !== undefined) {
                const fromArgs = extractItems(rec.arguments, depth + 1);
                if (fromArgs.length) return fromArgs;
            }
        }
        return [];
    };

    let rawItems = extractItems(toolArgs);
    if (!rawItems.length && msg?.content) rawItems = extractItems(msg.content);
    if (!rawItems.length) {
        console.warn('[EmojiSuggest] unparseable AI response:', JSON.stringify({ finish: (body.choices?.[0] as any)?.finish_reason, hasToolCalls: !!msg?.tool_calls?.length, snippet: String(toolArgs ?? msg?.content ?? '').slice(0, 300) }));
        throw new InputError('AIのツール応答を解釈できませんでした。もう一度お試しください。', 502);
    }
    const byKey = new Map<string, Record<string, unknown>>();
    for (const row of rawItems) {
        if (row && typeof row.key === 'string') byKey.set(row.key.trim(), row);
    }

    const results: EmojiSuggestOutput[] = [];
    for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i];
        const row = byKey.get(inp.key) ?? rawItems[i];
        if (!row) continue;
        const name = sanitizeSuggestedEmojiName(row.name) || sanitizeSuggestedEmojiName(inp.currentName) || 'emoji';
        const label = cleanEmojiMetadata(row.label, 48);
        const usage = cleanEmojiMetadata(row.usage, 180);
        results.push({ key: inp.key, name, label, usage });
    }
    if (!results.length) throw new InputError('AIが有効な名前を生成できませんでした。', 502);
    return results;
}

export function createEmojiManagerRoutes(sessions: Map<string,SettingsSession>, bot: BotClient): Router {
    const router = Router();
    type SuggestJob = {
        status: 'running' | 'done' | 'error';
        total: number;
        startedAt: number;
        items?: EmojiSuggestOutput[];
        error?: string;
    };
    const uploads = new Map<string, Scoped<Image>>();
    const previews = new Map<string, Scoped<Operation[]>>();
    const suggestJobs = new Map<string, Scoped<SuggestJob>>();
    const busyGuilds = new Set<string>();
    let activeEncodes = 0;
    let activeSuggests = 0;
    router.use(verifyAuth(sessions));
    router.use('/:guildId', async (req, res, next) => {
        try {
            const guildId = String(req.params.guildId);
            const session = (req as unknown as {session:SettingsSession}).session;
            const guild = snowflake(guildId) ? bot.client.guilds.cache.get(guildId) : undefined;
            if (!guild || await refreshSessionGuildPermissionLevel(bot,session,guildId) < 1)
                throw new InputError('このサーバーのスタッフ権限がありません。', 403);
            const [actor, self] = await Promise.all([
                guild.members.fetch({user: session.userId,force:true}).catch(() => null),
                guild.members.fetchMe({force:true}).catch(() => null),
            ]);
            const canManage = !!actor?.permissions.has(PermissionFlagsBits.ManageGuildExpressions)
                && !!self?.permissions.has([PermissionFlagsBits.ManageGuildExpressions,PermissionFlagsBits.CreateGuildExpressions]);
            if (!['GET','HEAD'].includes(req.method) && !canManage)
                throw new InputError('操作するスタッフとBotにDiscordの「サーバーの表現を管理」権限が必要です。Botには作成権限も必要です。',403);
            res.locals.ctx = { guild, userId:session.userId, canManage };
            res.set('Cache-Control','no-store');
            next();
        } catch (error) { fail(res,error); }
    });
    const fail = (res:Response,error:unknown) => res.status(error instanceof InputError? error.status : 502).json({error:safeError(error)});
    const ctx = (res:Response) => res.locals.ctx as {guild:Guild;userId:string;canManage:boolean};
    const scoped = <T>(items:Map<string,Scoped<T>>, id:unknown, res:Response) => {
        if (typeof id !== 'string') return undefined;
        expirySweep(items,Date.now());
        const entry = items.get(id); const {guild,userId}=ctx(res);
        return entry?.userId===userId && entry.guildId===guild.id ? entry.data : undefined;
    };
    router.get('/:guildId', async (_req,res) => {
        try {
            const {guild,canManage}=ctx(res);
            const [items,meta]=await Promise.all([guild.emojis.fetch(),readGuildEmojiMetadata(guild.id)]);
            res.json({ canManage, items:[...items.values()].map(e=>({ ...targetOf(e), url:e.imageURL({extension:e.animated?"gif":"png",size:128}),
                animated:!!e.animated, managed:!!e.managed, available:e.available!==false,
                label:meta[e.id]?.label??'', usage:meta[e.id]?.usage??'' })) });
        } catch (error) { fail(res,error); }
    });
    router.post('/:guildId/upload', express.raw({type:'application/octet-stream',limit:EMOJI_UPLOAD_LIMIT}), async (req,res) => {
        try {
            const now=Date.now(); expirySweep(uploads,now);
            const {guild,userId}=ctx(res);
            if (uploads.size>=96 || [...uploads.values()].filter(x=>x.userId===userId).length>=24 || activeEncodes>=3)
                throw new InputError('画像処理が混み合っています。少し待ってからお試しください。',429);
            activeEncodes++;
            try {
                const image=await prepareEmojiImage(req.body);
                const id=randomUUID();
                uploads.set(id,{guildId:guild.id,userId,expires:Date.now()+TIMEOUT,data:image});
                res.json({ id, size:image.bytes.length, type:image.type,
                    dataUrl:`data:${image.type};base64,${image.bytes.toString('base64')}` });
            } finally { activeEncodes--; }
        } catch (error) { fail(res,error); }
    });
    async function loadSuggestInputs(
        guild: Guild,
        res: Response,
        rawItems: Array<{ id?: unknown; imageId?: unknown }>,
    ): Promise<EmojiSuggestInput[]> {
        if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > EMOJI_BATCH_LIMIT) {
            throw new InputError(`一度に1〜${EMOJI_BATCH_LIMIT}件を指定してください。`);
        }
        const needGuildFetch = rawItems.some(item => typeof item?.id === 'string' && item.id);
        const guildEmojis = needGuildFetch ? await guild.emojis.fetch() : null;
        return Promise.all(rawItems.map(async (item, idx) => {
            let rawBytes: Buffer;
            let currentName: string | undefined;
            let key: string;
            if (typeof item?.id === 'string' && item.id) {
                if (!snowflake(item.id)) throw new InputError('絵文字IDが不正です。');
                const emoji = guildEmojis?.get(item.id);
                if (!emoji) throw new InputError('絵文字が見つかりません。一覧を更新してください。', 404);
                key = item.id;
                currentName = emoji.name ?? undefined;
                const url = emoji.imageURL({ extension: 'png', size: 128 });
                const imgRes = await fetch(url, { signal: AbortSignal.timeout(10_000) });
                if (!imgRes.ok) throw new InputError('絵文字画像の取得に失敗しました。', 502);
                rawBytes = Buffer.from(await imgRes.arrayBuffer());
            } else if (typeof item?.imageId === 'string' && item.imageId) {
                const uploaded = scoped(uploads, item.imageId, res);
                if (!uploaded) throw new InputError('画像が見つかりません。再アップロードしてください。', 404);
                key = item.imageId;
                rawBytes = uploaded.bytes;
            } else {
                throw new InputError(`${idx + 1}件目の対象IDが指定されていません。`);
            }
            const png = await sharp(rawBytes, { animated: false, limitInputPixels: 16_000_000 })
                .resize(128, 128, { fit: 'inside', withoutEnlargement: true })
                .png()
                .toBuffer();
            return { key, currentName, dataUrl: `data:image/png;base64,${png.toString('base64')}` };
        }));
    }

    router.post('/:guildId/suggest', async (req, res) => {
        if (activeSuggests >= 2) {
            fail(res, new InputError('AI命名が混み合っています。少し待ってからお試しください。', 429));
            return;
        }
        activeSuggests++;
        try {
            const { guild } = ctx(res);
            const inputs = await loadSuggestInputs(guild, res, [{ id: req.body?.id, imageId: req.body?.imageId }]);
            const [first] = await suggestEmojiMetadataBatch(inputs);
            res.json({ name: first.name, label: first.label, usage: first.usage });
        } catch (error) {
            fail(res, error);
        } finally {
            activeSuggests = Math.max(0, activeSuggests - 1);
        }
    });

    router.post('/:guildId/suggest-batch', async (req, res) => {
        expirySweep(suggestJobs, Date.now());
        if (activeSuggests >= 2) {
            fail(res, new InputError('AI命名が混み合っています。少し待ってからお試しください。', 429));
            return;
        }
        try {
            const { guild, userId } = ctx(res);
            const inputs = await loadSuggestInputs(guild, res, req.body?.items);
            const jobId = randomUUID();
            const job: SuggestJob = { status: 'running', total: inputs.length, startedAt: Date.now() };
            suggestJobs.set(jobId, { guildId: guild.id, userId, expires: Date.now() + TIMEOUT, data: job });
            activeSuggests++;
            void suggestEmojiMetadataBatch(inputs)
                .then(items => { job.status = 'done'; job.items = items; })
                .catch(err => { job.status = 'error'; job.error = safeError(err); })
                .finally(() => { activeSuggests = Math.max(0, activeSuggests - 1); });
            res.status(202).json({ jobId, status: job.status, total: job.total });
        } catch (error) {
            fail(res, error);
        }
    });

    router.get('/:guildId/suggest-jobs/:jobId', (req, res) => {
        const job = scoped(suggestJobs, req.params.jobId, res);
        if (!job) {
            fail(res, new InputError('AI命名ジョブが見つからないか期限切れです。', 404));
            return;
        }
        res.json({
            jobId: req.params.jobId,
            status: job.status,
            total: job.total,
            elapsedMs: Date.now() - job.startedAt,
            ...(job.items ? { items: job.items } : {}),
            ...(job.error ? { error: job.error } : {}),
        });
    });
    router.post('/:guildId/preview', async (req,res) => {
        try {
            const {guild,userId}=ctx(res);
            const rows=req.body?.operations;
            if (!Array.isArray(rows)||rows.length<1||rows.length>EMOJI_BATCH_LIMIT) throw new InputError('一度に1〜12件を指定してください。');
            const items=await guild.emojis.fetch();
            const ids=new Set<string>(), uploadIds=new Set<string>();
            const operations:Operation[]=rows.map((row: any)=>{
                if (!row || !['create','update','delete','replace'].includes(row.kind)) throw new InputError('操作の種類が不正です。');
                const kind=row.kind as Operation['kind'];
                let target:EmojiTarget|undefined, image:Image|undefined;
                if (kind!=='create') {
                    if (!snowflake(row.id)||ids.has(row.id)) throw new InputError('各絵文字は1回だけ指定してください。');
                    const e=items.get(row.id);
                    if (!e||e.managed) throw new InputError('存在しない絵文字、またはDiscord管理の絵文字は変更できません。');
                    ids.add(row.id); target=targetOf(e);
                }
                if (kind==='create'||kind==='replace') {
                    image=scoped(uploads,row.imageId,res);
                    if (!image||uploadIds.has(row.imageId)) throw new InputError('画像が見つからないか重複しています。再アップロードしてください。');
                    uploadIds.add(row.imageId);
                }
                if (kind!=='delete'&&!isEmojiName(row.name)) throw new InputError('Discord名は英数字・アンダースコアの2〜32文字です。');
                return {kind,target,name:kind==='delete'?undefined:row.name,image,imageId:image?row.imageId:undefined,
                    label:cleanEmojiMetadata(row.label,48),usage:cleanEmojiMetadata(row.usage,180)};
            });
            const now=Date.now(); expirySweep(previews,now);
            if (previews.size>=32) throw new InputError('処理が混み合っています。少し待ってください。',429);
            for (const [id,v] of previews) if (v.userId===userId&&v.guildId===guild.id) previews.delete(id);
            const id=randomUUID();
            previews.set(id,{ userId,guildId:guild.id,expires:now+TIMEOUT,data:operations });
            res.json({ id, operations:operations.map(({kind,target,name,label,usage,imageId})=>({kind,target,name,label,usage,imageId})) });
        } catch (error) { fail(res,error); }
    });
    router.post('/:guildId/apply', async (req,res) => {
        const {guild,userId}=ctx(res);
        const token=req.body?.id;
        const operations=scoped(previews,token,res);
        if (!operations) { fail(res,new InputError('プレビューが期限切れです。もう一度確認してください。',409)); return; }
        if (busyGuilds.has(guild.id)) { fail(res,new InputError('別の変更が実行中です。少し待ってください。',409)); return; }
        previews.delete(token);
        for (const op of operations) if (op.imageId) uploads.delete(op.imageId);
        busyGuilds.add(guild.id);
        try {
            const live=await guild.emojis.fetch();
            // Validate all targets against the preview before making the first mutation.
            for (const op of operations) if (op.target) {
                const e=live.get(op.target.id);
                if (!e || e.managed || JSON.stringify(targetOf(e))!==JSON.stringify(op.target))
                    throw new InputError('対象が確認後に変更されました。再度プレビューしてください。',409);
            }
            const metadata={...await readGuildEmojiMetadata(guild.id)};
            const reason=`Staff emoji manager: ${userId}`;
            const results: {ok:boolean;kind:Operation['kind'];name?:string;id?:string;error?:string}[]=[];
            for (const op of operations) {
                const target=op.target?live.get(op.target.id):undefined;
                let created:GuildEmoji|undefined;
                try {
                    // Creation first: never remove the existing emoji when the new image or the quota fails.
                    if (op.image) created=await guild.emojis.create({name:op.name!,attachment:op.image.bytes,roles:op.target?.roles,reason});
                    if (op.kind==='update'&&target&&op.name!==target.name) await target.edit({name:op.name,reason});
                    if ((op.kind==='delete'||op.kind==='replace')&&target) {
                        try { await target.delete(reason); }
                        catch (error) {
                            // A connection failure could mean Discord accepted the old deletion. Do not
                            // delete the new emoji unless we can positively confirm the old still exists.
                            const stillPresent = await guild.emojis.fetch(target.id,{force:true}).catch(() => null);
                            if (created && stillPresent) {
                                try { await created.delete(reason); }
                                catch { throw new InputError('旧絵文字を削除できず、新旧が両方残っている可能性があります。一覧を確認してください。'); }
                            }
                            throw error;
                        }
                        delete metadata[target.id];
                    }
                    const entryId=created?.id??target?.id;
                    if (entryId&&op.kind!=='delete') {
                        if (op.label||op.usage) metadata[entryId]={label:op.label,usage:op.usage};
                        else delete metadata[entryId];
                    }
                    try { await saveGuildEmojiMetadata(guild.id,metadata); }
                    catch { throw new InputError(op.kind==='update'&&op.name===op.target?.name
                        ? 'AI用メタデータの保存に失敗しました。' : 'Discordの変更は完了しましたが、AI用メタデータの保存に失敗しました。'); }
                    results.push({ok:true,kind:op.kind,name:op.name??op.target?.name,id:entryId});
                } catch (err) {
                    results.push({ok:false,kind:op.kind,name:op.name??op.target?.name,error:safeError(err)});
                }
            }
            res.json({results});
        } catch (error) { fail(res,error); }
        finally { busyGuilds.delete(guild.id); }
    });
    router.use((error: any,_req:Request,res:Response,_next:unknown) => fail(res,
        new InputError(error?.type==='entity.too.large'?'画像は1枚6 MB以下にしてください。':'画像のアップロードに失敗しました。',error?.type==='entity.too.large'?413:400)));
    return router;
}
