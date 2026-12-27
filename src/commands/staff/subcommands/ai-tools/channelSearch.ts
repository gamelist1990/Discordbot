import { ChannelType, PermissionsBitField, type ChatInputCommandInteraction, type Message } from 'discord.js';
import {boundedStaffPeriod,readStaffDiscordPeriod} from '../../../../core/ai/StaffDiscordMessagePeriod.js';
import { normalizePostChannel, staffPostChannelMatch } from '../StaffAIPostTarget.js';
import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import { buildSearchQuery, scoreSearchMatch } from '../../../../core/ai/SearchText.js';
import { canRunStaffGoal } from '../../../../core/ai/StaffAIGoalTask.js';

const SNOWFLAKE = /^\d{17,20}$/;
const MAX_SCANNED = 5000;
const DEFAULT_SCANNED = 2000;
const MAX_CONTEXT_PER_SIDE = 20;
const DEFAULT_CONTEXT_PER_SIDE = 10;
const MAX_SEARCH_RESPONSE_CHARS = 40_000;

function id(value: unknown): string | null {
    const text = String(value ?? '').trim();
    return SNOWFLAKE.test(text) ? text : null;
}

function positive(value: unknown, fallback: number, max: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

function contextSize(value: unknown): number {
    if (value === undefined || value === null) return DEFAULT_CONTEXT_PER_SIDE;
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_CONTEXT_PER_SIDE) : DEFAULT_CONTEXT_PER_SIDE;
}

function compareSnowflakes(a: string, b: string): number {
    return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
}

function staffDiscordContext(context: unknown) {
    const i = context as ChatInputCommandInteraction | null;
    return i?.guildId && i.user?.id && i.guild && i.client ? i : null;
}

// Only foreground Staff turns opt into this output-audience boundary.
const staffReplySurfaces = new WeakMap<object, {signal?: AbortSignal; audience: 'source' | 'invoker'}>();
export function bindStaffReadAudience(interaction: ChatInputCommandInteraction, signal?: AbortSignal,
    audience: 'source' | 'invoker' = 'source'): void {
    staffReplySurfaces.set(interaction, {signal, audience});
}
export function isStaffReadAudience(context: unknown): boolean {
    return !!context && typeof context === 'object' && staffReplySurfaces.has(context);
}
export function staffToolSignal(context: object): AbortSignal | undefined {
    return staffReplySurfaces.get(context)?.signal;
}

export function staffInvokerReadAudience(i: ChatInputCommandInteraction): boolean {
    return staffReplySurfaces.get(i)?.audience === 'invoker';
}

async function canUseReadAudience(i: ChatInputCommandInteraction): Promise<boolean> {
    return !staffInvokerReadAudience(i) || (i.deferred && i.ephemeral === true && !!i.guild
        && await canRunStaffGoal(i.guild, i.user.id).catch(() => false));
}

function executorCanRead(i: ChatInputCommandInteraction, channel: any): boolean {
    // The executor's own roles decide: a channel they can open in Discord is
    // a channel Staff AI may list, read and post to on their behalf.
    try {
        const member: any = (i as any).member ?? i.guild?.members?.cache?.get?.(i.user.id);
        if (!member || !channel?.permissionsFor) return false;
        return !!channel.permissionsFor(member)?.has([PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory]);
    } catch { return false; }
}

function safeForSourceAudience(i: ChatInputCommandInteraction, channel: any, source?: any): boolean {
    if (!isStaffReadAudience(i) || staffInvokerReadAudience(i) || channel?.id === i.channelId) return true;
    if (staffGuildReadableChannel(i, channel)) return true;
    if (executorCanRead(i, channel)) return true;
    // A restricted target is safe only when its read permissions are at least
    // as permissive as the source for every possible role/member combination.
    if (!source || source.guildId !== i.guildId || source.isThread?.() || channel.isThread?.()
        || (channel.nsfw && !source.nsfw)) return false;
    const from = source.permissionOverwrites?.cache;
    const to = channel.permissionOverwrites?.cache;
    if (!from || !to) return false;
    const mask = PermissionsBitField.Flags.ViewChannel | PermissionsBitField.Flags.ReadMessageHistory;
    for (const key of new Set([...from.keys(), ...to.keys()])) {
        const a = from.get(key), b = to.get(key);
        if (a && b && a.type !== b.type) return false;
        const sourceAllow = (a?.allow.bitfield ?? 0n) & mask;
        const sourceDeny = (a?.deny.bitfield ?? 0n) & mask;
        const targetAllow = (b?.allow.bitfield ?? 0n) & mask;
        const targetDeny = (b?.deny.bitfield ?? 0n) & mask;
        if ((sourceAllow & ~targetAllow) !== 0n || (targetDeny & ~sourceDeny) !== 0n) return false;
    }
    return true;
}

export function staffGuildReadableChannel(i: ChatInputCommandInteraction, channel: any): boolean {
    // Across channels, fail closed unless the target can be read by the entire
    // guild with no view/history denies, or the executor themselves can read
    // it through their own roles.
    const required = [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory];
    const everyone = i.guild?.roles?.everyone;
    const overwrites = channel?.permissionOverwrites?.cache;
    if (!!everyone && !!overwrites && !channel.nsfw && !channel.isThread?.()
        && !!channel.permissionsFor(everyone)?.has(required)
        && [...overwrites.values()].every(entry => required.every(flag => !entry.deny.has(flag)))) return true;
    return executorCanRead(i, channel);
}

async function readableBy(channel: any, guildId: string, requester: any, bot: any, requireThreadMembers = false): Promise<boolean> {
    if (!channel || channel.guildId !== guildId || !channel.isTextBased?.() || !channel.messages?.fetch
        || !channel.permissionsFor) return false;
    for (const member of [requester, bot]) {
        const permissions = member && channel.permissionsFor(member);
        if (!permissions?.has([PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory]))
            return false;
        if (requireThreadMembers && (channel.isThread?.() || channel.type === ChannelType.PrivateThread)) {
            const membership = await channel.members?.fetch({member:member.id, force:true, cache:false}).catch(() => null);
            if (membership?.id !== member.id) return false;
        } else if (channel.type === ChannelType.PrivateThread && !permissions.has(PermissionsBitField.Flags.ManageThreads)
            && !await channel.members.fetch(member.id).catch(() => null)) return false;
    }
    return true;
}

async function freshMembers(i: ChatInputCommandInteraction) {
    return Promise.all([
        i.guild!.members.fetch({user:i.user.id,force:true}).catch(() => null),
        i.guild!.members.fetchMe({force:true}).catch(() => null),
    ]);
}

export async function staffReadableChannel(context: unknown, requestedChannel: unknown, requestedName?: unknown) {
    const i = staffDiscordContext(context);
    if (!i) return { error: 'DISCORD_ERROR: Discordサーバー内のスタッフAIから実行してください。' };
    const signal = staffToolSignal(i);
    signal?.throwIfAborted();
    if (!await canUseReadAudience(i)) return {error:'DISCORD_DENIED: 本人限定の応答またはスタッフ権限を確認できません。'};
    signal?.throwIfAborted();
    let channelId = requestedChannel == null ? null : id(requestedChannel);
    if (requestedChannel != null && !channelId) return { error: 'DISCORD_ERROR: チャンネルIDが不正です。名前は channel_name で指定できます。' };
    if (!channelId && requestedName != null) {
        const found = await findDiscordChannels(context, requestedName);
        if (found.status !== 'found') return { error: JSON.stringify(found) };
        channelId = found.channels[0].channel_id;
    }
    channelId ??= i.channelId;
    const [channel, [requester,bot], source] = await Promise.all([
        i.client.channels.fetch(channelId,{force:true}).catch(() => null), freshMembers(i),
        channelId === i.channelId || !isStaffReadAudience(i) || staffInvokerReadAudience(i)
            ? null : i.client.channels.fetch(i.channelId,{force:true}).catch(() => null),
    ]);
    if (!channel || !('guild' in channel) || !channel.isTextBased() || !('messages' in channel)
        || !await readableBy(channel,i.guildId!,requester,bot,staffInvokerReadAudience(i)) || !safeForSourceAudience(i, channel, source))
        return { error: 'DISCORD_DENIED: 指定先を参照できないか、依頼者またはBotに履歴閲覧権限がありません。' };
    signal?.throwIfAborted();
    return { channel, guildId: i.guildId };
}

type ChannelMatch = {channel_id:string;name:string;category:string|null;url:string};
export async function findDiscordChannels(context: unknown, query: unknown,
     canAccess?: (channel: any) => Promise<boolean>, signal?: AbortSignal,
     observation?: {fallbackName?: string}): Promise<{
     status:'found'|'ambiguous'|'not_found'|'unavailable'|'denied'; channels:ChannelMatch[]; note?:string;
}> {
    const i = staffDiscordContext(context);
    const requested = typeof query === 'string' ? query.trim() : '';
    const key = requested.length <= 100 ? normalizePostChannel(requested) : '';
    if (!i || !key) return {status:'unavailable',channels:[],note:'サーバー内でチャンネル名を指定してください。'};
    signal ??= staffToolSignal(i);
    signal?.throwIfAborted();
    if (!await canUseReadAudience(i)) return {status:'denied',channels:[]};
    signal?.throwIfAborted();
    const [all,[requester,bot],source] = await Promise.all([
        i.guild!.channels.fetch().catch(() => null), freshMembers(i),
        i.client.channels.fetch(i.channelId,{force:true}).catch(() => null),
    ]);
    if (!all || !requester || !bot) return {status:'unavailable',channels:[],note:'チャンネル一覧または閲覧権限を確認できませんでした。'};
    const threads = canAccess || staffInvokerReadAudience(i)
        ? await i.guild!.channels.fetchActiveThreads?.().catch(() => null) : null;
    const candidates = new Map([...all.values(), ...(threads?.threads.values() ?? []), source].flatMap(c => c && 'guild' in c ? [[c.id, c] as const] : []));
    const rank = (name: string, partial: boolean) => [...candidates.values()].flatMap(c => {
        if (!c || c.guildId !== i.guildId || !c.isTextBased() || !('messages' in c)) return [];
        const normalized = normalizePostChannel(name);
        const exact = staffPostChannelMatch(name,c.name);
        const score = exact ? exact + 1 : partial && normalized.length >= 2 && normalizePostChannel(c.name).includes(normalized) ? 1 : 0;
        return score ? [{c,score}] : [];
    });
    let rows = rank(requested, true);
    // Preserve literal channel names first; retry only when the name itself
    // did not match, removing conversational filler around the generic noun.
    if (!rows.length && !canAccess) {
        const shortened = requested.normalize('NFKC')
            .replace(/(?:の\s*[さねよ]|(?:って|とか)(?:\s*[さねよ])?)?\s*チャンネル(?:\s*[のさねよ])?$/u, '')
            .trim();
        if (shortened !== requested && normalizePostChannel(shortened).length >= 2)
            rows = rank(shortened, true);
    }
    // Absence is different from an inaccessible match. Reuse the same guild
    // snapshot and member checks, and never use partial matches on the fallback.
    const readOnly = canAccess ? undefined : observation;
    if (!rows.length && readOnly?.fallbackName) rows = rank(readOnly.fallbackName, false);
    rows.sort((a, b) => b.score - a.score);
    let max = canAccess ? 0 : rows[0]?.score ?? 0;
    const channels:ChannelMatch[] = [];
    for (const {c,score} of rows) {
        signal?.throwIfAborted();
        if (max && score < max) break;
        if (!await (canAccess ? canAccess(c) : readableBy(c,i.guildId!,requester,bot,staffInvokerReadAudience(i)))
            || !safeForSourceAudience(i, c, source)) continue;
        max = score;
        const parent = c.parent;
        const category = parent?.permissionsFor(requester)?.has(PermissionsBitField.Flags.ViewChannel)
            && parent.permissionsFor(bot)?.has(PermissionsBitField.Flags.ViewChannel) ? parent.name : null;
        channels.push({channel_id:c.id,name:c.name,category,url:`https://discord.com/channels/${i.guildId}/${c.id}`});
        if (channels.length >= 8) break;
    }
    if (!channels.length) return {status:readOnly && rows.length ? 'denied' : 'not_found',channels,note:'閲覧可能な一致候補がありません。正式名の一部や略称で再検索するか、list_discord_channels の一覧から識別してください。'};
    if (channels.length > 1) return {status:'ambiguous',channels,note:'同名・類似候補を勝手に選ばず、利用者に確認するか list_discord_channels の一覧で文脈から識別してください。'};
    return {status:'found',channels};
}

export const findDiscordChannelsDefinition:OpenAITool = {type:'function',function:{
    name:'find_discord_channels',
    description:'Discordチャンネルを名前・略称・部分一致で同じサーバー内から探す。チャンネルIDをユーザーに聞く前にこのツールを使う。取得したchannel_idを履歴ツールに渡す。名前の聞き取りが曖昧なときや候補が特定できないときは list_discord_channels の一覧から識別する。投稿は行わない。',
    parameters:{type:'object',properties:{query:{type:'string',description:'対象チャンネル名だけ。例: vc雑談'}},required:['query'],additionalProperties:false},
}};
export const findDiscordChannelsHandler:ToolHandler = async (args,context) => findDiscordChannels(context,args?.query);

const MAX_LISTED_CHANNELS = 120;
export async function listDiscordChannels(context: unknown): Promise<{
    status:'ok'|'unavailable'|'denied'; channels:ChannelMatch[]; current_channel_id?:string; truncated?:boolean; note?:string;
}> {
    const i = staffDiscordContext(context);
    if (!i) return {status:'unavailable',channels:[],note:'サーバー内で実行してください。'};
    const signal = staffToolSignal(i);
    signal?.throwIfAborted();
    if (!await canUseReadAudience(i)) return {status:'denied',channels:[]};
    signal?.throwIfAborted();
    const [all,[requester,bot],source] = await Promise.all([
        i.guild!.channels.fetch().catch(() => null), freshMembers(i),
        i.client.channels.fetch(i.channelId,{force:true}).catch(() => null),
    ]);
    if (!all || !requester || !bot) return {status:'unavailable',channels:[],note:'チャンネル一覧または閲覧権限を確認できませんでした。'};
    const threads = staffInvokerReadAudience(i)
        ? await i.guild!.channels.fetchActiveThreads?.().catch(() => null) : null;
    const candidates = [...new Map([...all.values(), ...(threads?.threads.values() ?? []), source]
        .flatMap(c => c && 'guild' in c ? [[c.id, c] as const] : [])).values()]
        .filter(c => c.guildId === i.guildId && c.isTextBased() && 'messages' in c);
    const positionOf = (c: any) => typeof c.position === 'number' ? c.position : 0;
    candidates.sort((a, b) => ((a.parent?.name ?? '') < (b.parent?.name ?? '') ? -1
        : (a.parent?.name ?? '') > (b.parent?.name ?? '') ? 1
        : positionOf(a) - positionOf(b) || compareSnowflakes(a.id, b.id)));
    const checked = await Promise.all(candidates.map(async c => {
        signal?.throwIfAborted();
        if (!await readableBy(c, i.guildId!, requester, bot, staffInvokerReadAudience(i))
            || !safeForSourceAudience(i, c, source)) return null;
        const parent = c.parent;
        const category = parent?.permissionsFor(requester)?.has(PermissionsBitField.Flags.ViewChannel)
            && parent.permissionsFor(bot)?.has(PermissionsBitField.Flags.ViewChannel) ? parent.name : null;
        return {channel_id:c.id, name:c.name, category,
            url:`https://discord.com/channels/${i.guildId}/${c.id}`} as ChannelMatch;
    }));
    const channels = checked.filter((row): row is ChannelMatch => row !== null);
    return {status:'ok', channels:channels.slice(0, MAX_LISTED_CHANNELS),
        current_channel_id:i.channelId, truncated:channels.length > MAX_LISTED_CHANNELS,
        note:'対象チャンネルをこの一覧の名前・カテゴリから識別し、channel_idを履歴・検索ツールへ渡してください。'};
}
export const listDiscordChannelsDefinition:OpenAITool = {type:'function',function:{
    name:'list_discord_channels',
    description:'同じサーバーで依頼者とBotが閲覧できるチャンネルの一覧（名前・カテゴリ・channel_id）を返す。チャンネル名の聞き取りが曖昧なとき、略称や別名で find_discord_channels が特定できないときは、この一覧から対象を識別して channel_id を選ぶ。投稿は行わない。',
    parameters:{type:'object',properties:{},additionalProperties:false},
}};
export const listDiscordChannelsHandler:ToolHandler = async (_args,context) => listDiscordChannels(context);

export const searchChannelMessagesDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'search_channel_messages',
        description: 'Discordの古い会話をキーワードで検索。クエリは単語に分割され、フレーズ一致（スペースを除いた連結形でも一致）＞全単語の部分一致（順不同）＞一部単語一致の順に一致度が高いものから返すため、言い回しやスペース・助詞の違いで取りこぼしにくい。ヒットした投稿だけでなく前後各10件（調整可、各最大20件）をDiscord APIで自動fetchし、時系列の会話文脈とともに返す。最大5000件まで遡れる。0件のときは試した単語と条件が返るので、言い換えてもう一度探すこと。文脈のない断片から話題・発言者を推測しない。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '検索語句（単語に分割して部分一致でも探す。大文字小文字・全角半角は区別しない）。' },
                channel_id: { type: 'string', description: '省略時は現在のチャンネル。別チャンネルは同一サーバーで閲覧権限必須。' },
                channel_name: { type: 'string', description: '別チャンネルを名前だけで指定する場合に使用。' },
                limit: { type: 'integer', minimum: 1, maximum: 15, description: '返すヒット数（初期値8）。' },
                scan_limit: { type: 'integer', minimum: 1, maximum: 5000, description: '過去に調べるメッセージ数（初期値2000、最大5000）。' },
                before: { type: 'string', description: 'さらに古く検索するときのnext_before。' },
                context_before: { type: 'integer', minimum: 0, maximum: 20, description: '各ヒットより前（古い）のメッセージ取得数。初期値10。' },
                context_after: { type: 'integer', minimum: 0, maximum: 20, description: '各ヒットより後（新しい）のメッセージ取得数。初期値10。' },
                include_context: { type: 'boolean', description: '前後文脈を取得するか。初期値true。falseでヒット一覧のみ。' },
            },
            required: ['query'],
        },
    },
};

export const readDiscordChannelPeriodDefinition: OpenAITool = {
    type:'function',function:{name:'read_discord_channel_period',
        description:'指定したDiscordチャンネルだけの期間内メッセージを取得。話題や文章を単語検索だけでは特定できない時に使う。時差付きISOでsince,untilを指定、または過去hours時間。既定48時間、上限7日・走査150件。',
        parameters:{type:'object',properties:{
            channel_id:{type:'string',description:'同じサーバーのチャンネルID。省略は現在地。'},
            channel_name:{type:'string',description:'IDが分からない対象のチャンネル名。'},
            since:{type:'string'},until:{type:'string'},hours:{type:'integer',minimum:1,maximum:168},
            limit:{type:'integer',minimum:1,maximum:25},
        },additionalProperties:false}},
};
export const readDiscordChannelPeriodHandler:ToolHandler=async (args,context)=>{
    const period=boundedStaffPeriod(args);
    if(!period)return {ok:false,error:'時差付き日時で、過去7日分以内の期間を指定してください。'};
    const access=await staffReadableChannel(context,args.channel_id,args.channel_name);
    if('error' in access)return {ok:false,error:access.error};
    const i=context as ChatInputCommandInteraction;
    const visible=await i.client.channels.fetch(access.channel.id,{force:true}).catch(()=>null);
    if(!i.guild||!visible||!('guild' in visible)||visible.guildId!==i.guildId||!visible.isTextBased()||!('messages' in visible)
        || !safeForSourceAudience(i, visible, visible.id === i.channelId ? visible : await i.client.channels.fetch(i.channelId,{force:true}).catch(()=>null)))
        return {ok:false,error:'このサーバーで履歴を取得できるチャンネルではありません。'};
    const requester=await i.guild.members.fetch({user:i.user.id,force:true}).catch(()=>null);
    const bot=await i.guild.members.fetchMe({force:true}).catch(()=>null);
    for(const person of [requester,bot]){
        if(!person||!visible.permissionsFor(person)?.has(['ViewChannel','ReadMessageHistory']))
            return {ok:false,error:'依頼者またはBotに履歴閲覧権限がありません。'};
        if(visible.type===ChannelType.PrivateThread&&!visible.permissionsFor(person)?.has('ManageThreads')
            &&!await visible.members.fetch(person.id).catch(()=>null))
            return {ok:false,error:'非公開スレッドへの権限がありません。'};
    }
    try{
        const r=await readStaffDiscordPeriod(visible,period);
        return {ok:true,channel_id:visible.id,since:new Date(period.start).toISOString(),
            until:new Date(period.end).toISOString(),scanned:r.scanned,complete:r.complete,
            messages:r.messages.slice(0,positive(args.limit,12,25)).reverse().map(m=>({
                date:m.createdAt.toISOString(),text:m.content.slice(0,360),
                link:`https://discord.com/channels/${i.guildId}/${visible.id}/${m.id}`,
            }))};
    }catch{return {ok:false,error:'Discordから期間内の履歴を取得できませんでした。'};}
};

export const fetchDiscordMessageDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'fetch_discord_message',
        description: '特定のDiscord発言をIDまたはURLで直接fetchし本文・添付・投稿日時・元リンクを取得。検索結果を詳しく確認するときにも使用可能。',
        parameters: {
            type: 'object',
            properties: {
                message_id: { type: 'string', description: 'DiscordメッセージID（message_urlといずれか一方）。' },
                message_url: { type: 'string', description: 'DiscordのメッセージURL（https://discord.com/channels/...）。' },
                channel_id: { type: 'string', description: 'message_idと併用するチャンネルID。省略時は現在のチャンネル。' },
            },
        },
    },
};

function data(message: Message, guild: string, channel: string, maxChars: number) {
    return {
        message_id: message.id,
        author_id: message.author?.id,
        author: message.member?.displayName || message.author?.username || 'unknown',
        created_at: message.createdAt?.toISOString?.() ?? null,
        content: (message.content || '').slice(0, maxChars),
        truncated: (message.content?.length || 0) > maxChars,
        attachments: [...(message.attachments?.values?.() || [])].slice(0, 5)
            .map(file => ({ name: file.name, url: file.url, content_type: file.contentType })),
        url: 'https://discord.com/channels/' + guild + '/' + channel + '/' + message.id,
    };
}

/** Compact context keeps long conversations within the Gemma context budget. */
function contextMessage(message: Message) {
    return {
        message_id: message.id,
        author: message.member?.displayName || message.author?.username || 'unknown',
        created_at: message.createdAt?.toISOString?.() ?? null,
        content: (message.content || '').slice(0, 180),
        truncated: (message.content?.length || 0) > 180,
        attachments: [...(message.attachments?.values?.() || [])].slice(0, 2)
            .map(file => file.name),
    };
}

type ContextMessage = ReturnType<typeof contextMessage>;
interface NearbyContext {
    before: ContextMessage[];
    after: ContextMessage[];
    requested_before: number;
    requested_after: number;
    status: 'ok' | 'unavailable' | 'partial';
    error?: string;
    truncated_for_budget?: boolean;
}

function trimSearchResponse(payload: { results: Array<{ context?: NearbyContext }> }): void {
    // The model needs actual chronological conversation, not a 100KB tool response.
    // Prefer keeping nearest messages and at least the hit itself.
    let size = JSON.stringify(payload).length;
    while (size > MAX_SEARCH_RESPONSE_CHARS) {
        const candidate = payload.results
            .map(hit => hit.context)
            .filter((context): context is NearbyContext => !!context && (context.before.length > 0 || context.after.length > 0))
            .sort((a, b) => (b.before.length + b.after.length) - (a.before.length + a.after.length))[0];
        if (!candidate) break;
        if (candidate.before.length > candidate.after.length) candidate.before.shift();
        else if (candidate.after.length) candidate.after.pop();
        else candidate.before.shift();
        candidate.truncated_for_budget = true;
        candidate.status = 'partial';
        size = JSON.stringify(payload).length;
    }
}

export const searchChannelMessagesHandler: ToolHandler = async (args, context) => {
    const query = String(args?.query ?? '').trim();
    if (!query || query.length > 180) return 'SEARCH_ERROR: queryは1〜180文字で指定してください。';
    const startBefore = args?.before == null ? null : id(args.before);
    if (args?.before != null && !startBefore) return 'SEARCH_ERROR: beforeにはメッセージIDを指定してください。';
    const access = await staffReadableChannel(context, args?.channel_id, args?.channel_name);
    if ('error' in access) return access.error;
    const channel = access.channel;
    const signal = context && typeof context === 'object' ? staffToolSignal(context) : undefined;
    const scanLimit = positive(args?.scan_limit, DEFAULT_SCANNED, MAX_SCANNED);
    const resultLimit = positive(args?.limit, 8, 15);
    const includeContext = args?.include_context !== false;
    const beforeCount = includeContext ? contextSize(args?.context_before) : 0;
    const afterCount = includeContext ? contextSize(args?.context_after) : 0;
    const built = buildSearchQuery(query);
    interface RankedMatch { message: Message; level: 1 | 2 | 3; matchedTerms: string[] }
    // 一致度の高い順に返すため、階層ごとに候補を集める（各階層内はスキャン順＝新しい順）。
    // フレーズ一致が上限に達したら即終了し、それ以外はスキャン範囲を最後まで見てから下位階層で埋める。
    const phraseMatches: RankedMatch[] = [];
    const wordMatches: RankedMatch[] = [];
    const partialMatches: RankedMatch[] = [];
    const tierCounts = { phrase: 0, allWords: 0, partial: 0 };
    let scanned = 0;
    let before = startBefore ?? undefined;
    let exhausted = false;

    while (scanned < scanLimit && phraseMatches.length < resultLimit) {
        signal?.throwIfAborted();
        const size = Math.min(100, scanLimit - scanned);
        let page: Awaited<ReturnType<typeof channel.messages.fetch>>;
        try { page = await channel.messages.fetch({ limit: size, ...(before ? { before } : {}) }); }
        catch { return 'SEARCH_ERROR: Discord APIの履歴取得に失敗しました。'; }
        const messages = Array.from(page.values()).sort((a, b) => compareSnowflakes(b.id, a.id));
        if (!messages.length) { exhausted = true; break; }

        let processed = 0;
        for (const message of messages) {
            processed += 1;
            const match = scoreSearchMatch(message.content ?? '', built);
            if (match.level === 3) {
                tierCounts.phrase += 1;
                phraseMatches.push({ message, level: 3, matchedTerms: match.matchedTerms });
                if (phraseMatches.length >= resultLimit) break;
            } else if (match.level === 2) {
                tierCounts.allWords += 1;
                if (wordMatches.length < resultLimit) wordMatches.push({ message, level: 2, matchedTerms: match.matchedTerms });
            } else if (match.level === 1) {
                tierCounts.partial += 1;
                if (partialMatches.length < resultLimit) partialMatches.push({ message, level: 1, matchedTerms: match.matchedTerms });
            }
        }
        scanned += processed;
        // When limit hits mid-page, start the next search after the last inspected
        // message rather than skipping uninspected matches on the same Discord page.
        const next = messages[processed - 1].id;
        if (before === next) break;
        before = next;
        if (processed === messages.length && messages.length < size) { exhausted = true; break; }
    }
    const matches = [...phraseMatches, ...wordMatches, ...partialMatches].slice(0, resultLimit);

    const results: Array<ReturnType<typeof data> & { match_level: number; matched_terms: string[]; context?: NearbyContext }> = [];
    for (const hit of matches) {
        signal?.throwIfAborted();
        const result: ReturnType<typeof data> & { match_level: number; matched_terms: string[]; context?: NearbyContext } =
            { ...data(hit.message, access.guildId!, channel.id, 850), match_level: hit.level, matched_terms: hit.matchedTerms };
        if (includeContext) {
            const nearby: NearbyContext = {
                before: [], after: [],
                requested_before: beforeCount, requested_after: afterCount, status: 'ok',
            };
            if (beforeCount || afterCount) {
                // One bounded Discord request per match. Unlike search-page snippets,
                // around also fetches messages just outside the scanned window.
                try {
                    const collection = await channel.messages.fetch({
                        around: hit.message.id,
                        limit: Math.min(100, beforeCount + afterCount + 1),
                    });
                    const timeline = Array.from(collection.values());
                    const older = timeline
                        .filter(item => compareSnowflakes(item.id, hit.message.id) < 0)
                        .sort((a, b) => compareSnowflakes(b.id, a.id))
                        .slice(0, beforeCount)
                        .reverse();
                    const newer = timeline
                        .filter(item => compareSnowflakes(item.id, hit.message.id) > 0)
                        .sort((a, b) => compareSnowflakes(a.id, b.id))
                        .slice(0, afterCount);
                    nearby.before = older.map(contextMessage);
                    nearby.after = newer.map(contextMessage);
                    // Nearby may be shorter near the start/end of a channel.
                    // Do not claim those messages exist if Discord did not return them.
                    nearby.status = 'ok';
                } catch {
                    nearby.status = 'unavailable';
                    nearby.error = 'Discordの周辺メッセージ取得に失敗。検索ヒット自体は取得済み。';
                }
            }
            result.context = nearby;
        }
        results.push(result);
    }

    const payload = {
        query, channel_id: channel.id, scanned, results,
        terms: built.terms,
        match_summary: { phrase: tierCounts.phrase, all_words: tierCounts.allWords, partial: tierCounts.partial },
        next_before: exhausted ? null : before ?? null,
        note: 'ヒットと周辺発言はいずれもDiscordから取得した実データ。結果は一致度順（match_level 3=フレーズ一致、2=全単語一致、1=一部単語一致）で、各一致度内は新しい順。各結果のcontext.beforeは古い順、context.afterは新しい順。contextがunavailableの場合は会話の流れを推測しない。返信関係は自動確定しない。',
        ...(results.length === 0 ? {
            tried: {
                query, terms: built.terms, phrase: built.phrase, concatenated: built.concatenated,
                scanned, scan_limit: scanLimit, channel_id: channel.id,
            },
            retry_hint: '0件だった。試した条件はtriedの通り。この結果だけで「なかった」と結論せず、単語を減らす・言い換える・scan_limitを増やす・別のチャンネルを見るなど、条件を変えてもう一度探すこと。',
        } : {}),
    };
    trimSearchResponse(payload);
    return JSON.stringify(payload);
};

export const fetchDiscordMessageHandler: ToolHandler = async (args, context) => {
    let messageId = id(args?.message_id);
    let channelId = args?.channel_id;
    if (args?.message_url) {
        let url: URL;
        try { url = new URL(String(args.message_url)); }
        catch { return 'FETCH_ERROR: Discord URLとして解析できません。'; }
        const match = /^\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})\/?$/.exec(url.pathname);
        if (url.protocol !== 'https:' || !['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(url.hostname)
            || !match || match[1] !== (context as ChatInputCommandInteraction)?.guildId) {
            return 'FETCH_DENIED: このサーバー内の正規DiscordメッセージURLだけ参照できます。';
        }
        [, , channelId, messageId] = match;
    }
    if (!messageId) return 'FETCH_ERROR: 有効なmessage_idまたはmessage_urlが必要です。';
    const access = await staffReadableChannel(context, channelId);
    if ('error' in access) return access.error;
    const message = await access.channel.messages.fetch(messageId).catch(() => null) as Message | null;
    if (!message || message.id !== messageId) return 'FETCH_ERROR: 対象のメッセージが見つかりません。';
    return JSON.stringify(data(message, access.guildId!, access.channel.id, 4000));
};
