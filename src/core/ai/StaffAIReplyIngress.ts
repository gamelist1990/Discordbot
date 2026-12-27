import { MessageFlags, type ChatInputCommandInteraction, type Message, type MessageEditOptions, type MessageReplyOptions } from 'discord.js';
import { database } from '../persistence/Database.js';
import type { AIConversationEntry } from './AIConversationHistory.js';
import { canRunStaffGoal } from './StaffAIGoalTask.js';
import { staffScheduleChannelError } from './StaffAIScheduleChannel.js';

const safementions={parse:[] as never[],repliedUser:false};
const marked=new Map<string,number>();
const admitted=new Map<string,number>();
const replyTargets=new WeakMap<object,string>();
const pending=new WeakMap<Message,Promise<boolean>>();
const TTL=7*86400000;

function remember(set:Map<string,number>,key:string,cap:number) {
    set.set(key,Date.now());
    if(set.size>cap)set.delete(set.keys().next().value!);
}
function markKey(guild:string,channel:string,message:string){return `${guild}/${channel}/${message}`;}
export function markStaffAIReply(guild:string|null,channel:string,id:string):void{
    if(guild&&/^\d{17,20}$/u.test(id))remember(marked,markKey(guild,channel,id),8192);
}
export function staffReplyTransportTarget(i:object){return replyTargets.get(i);}

async function inspect(message:Message):Promise<boolean>{
    const ref=message.reference,gid=message.guildId,bot=message.client.user?.id;
    if(!gid||!bot||message.author.bot||message.webhookId||message.system||!ref?.messageId
        ||ref.channelId!==message.channelId||(ref.guildId&&ref.guildId!==gid))return false;
    const id=ref.messageId;
    const key=markKey(gid,message.channelId,id);
    const cachedAt=marked.get(key);
    if(cachedAt!==undefined&&Date.now()-cachedAt<TTL)return true;
    // Skip obvious replies to another user without querying the Staff dataset.
    const replyUser=message.mentions?.repliedUser;
    if(replyUser&&replyUser.id!==bot)return false;
    const cached=message.channel.isTextBased()?message.channel.messages.cache.get(id):undefined;
    if(cached&&(cached.author.id!==bot||cached.flags?.has(MessageFlags.Ephemeral)))return false;
    const dataset=await database.get<AIConversationEntry[]>(gid,`Guild/${gid}/dataset`,[])??[];
    if(dataset.some(row=>Date.now()-row.timestamp<TTL&&(
        row.channelId===message.channelId&&row.staffReplyMessageId===id
        ||row.staffPost?.channelId===message.channelId&&row.staffPost.messageId===id))){
        markStaffAIReply(gid,message.channelId,id);return true;
    }
    // Legacy Discord metadata is allowed only when it identifies the exact full
    // slash subcommand and author; "staff" alone is not enough.
    const legacy=cached??(replyUser?.id===bot?await message.fetchReference().catch(()=>null):null);
    if(legacy?.author.id===bot&&legacy.channelId===message.channelId&&legacy.guildId===gid
        &&!legacy.flags?.has(MessageFlags.Ephemeral)
        &&legacy.interaction?.commandName?.trim().replace(/^\//u,'').toLowerCase()==='staff ai'){
        markStaffAIReply(gid,message.channelId,id);return true;
    }
    return false;
}
/** Shared by other bot listeners so they do not also answer a Staff thread. */
export function isStaffAIReplyMessage(m:Message):Promise<boolean>{
    if(!m.reference?.messageId)return Promise.resolve(false);
    let result=pending.get(m);
    if(!result){result=inspect(m).catch(()=>false);pending.set(m,result);}
    return result;
}

function replyPayload(input:any):MessageReplyOptions {
    if(typeof input==='string')return {content:input,allowedMentions:safementions,failIfNotExists:true};
    const {content,embeds,files,components}=input??{};
    return {content,embeds,files,components,allowedMentions:safementions,failIfNotExists:true};
}
function transport(message:Message,prompt:string,targetId:string):ChatInputCommandInteraction{
    let sent:Message|undefined;
    const i={
        id:message.id, guildId:message.guildId, guild:message.guild, channelId:message.channelId,
        channel:message.channel, user:message.author, member:message.member, client:message.client,
        createdTimestamp:message.createdTimestamp, locale:'ja', guildLocale:message.guild?.preferredLocale,
        deferred:false,replied:false,
        options:{
            getString:(name:string)=>name==='prompt'?prompt:name==='reply_to'?targetId:null,
            getBoolean:()=>null,getChannel:()=>null,getAttachment:()=>null,
        },
        async deferReply(){
            if(sent)return;
            sent=await message.reply(replyPayload('考え中…'));
            i.deferred=true;
            markStaffAIReply(message.guildId,message.channelId,sent.id);
        },
        async reply(payload:any){
            if(sent)return await i.editReply(payload);
            sent=await message.reply(replyPayload(payload));i.replied=true;
            markStaffAIReply(message.guildId,message.channelId,sent.id);
            return sent;
        },
        async editReply(payload:any){
            if(!sent)throw Error('Missing Staff AI message reply');
            return sent.edit(replyPayload(payload) as MessageEditOptions);
        },
        async fetchReply(){if(!sent)throw Error('Missing Staff AI message reply');return sent;},
        async followUp(payload:any){
            if(payload?.ephemeral||payload?.flags===64)throw Error('A public message cannot deliver a private interaction reply');
            const out=await message.reply(replyPayload(payload));
            markStaffAIReply(message.guildId,message.channelId,out.id);
            return out;
        },
    };
    replyTargets.set(i,targetId);
    return i as unknown as ChatInputCommandInteraction;
}
export async function routeStaffAIReply(message:Message,run?:(i:ChatInputCommandInteraction)=>Promise<void>):Promise<boolean>{
    const guild=message.guild,bot=message.client.user?.id;
    const targetId=message.reference?.messageId;
    if(!guild||!bot||!targetId)return false;
    if(!await isStaffAIReplyMessage(message))return false;
    // Recognized but unauthorized replies are handled by ignoring, never by
    // forwarding a privileged Staff AI answer or sending another bot persona.
    if(!await canRunStaffGoal(guild,message.author.id))return true;
    if(await staffScheduleChannelError(message.channel,guild.id,message.author.id,true))return true;
    const prompt=message.content.replace(new RegExp(`<@!?${bot}>`,'gu'),'').trim();
    if(!prompt||prompt.length>3500||admitted.has(message.id))return true;
    remember(admitted,message.id,8192);
    const execute=run??(await import('../../commands/staff/subcommands/ai.js')).subcommandHandler.execute;
    await execute(transport(message,prompt,targetId));
    return true;
}
