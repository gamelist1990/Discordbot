import { writePublicAnswer } from '../../../core/ai/PublicAnswerWriter.js';
import { publicAnswerText } from '../../../core/ai/PublicAnswerBoundary.js';
import { createHash } from 'node:crypto';
import { DiscordAPIError, type ChatInputCommandInteraction, type Message } from 'discord.js';
import { canRunStaffGoal } from '../../../core/ai/StaffAIGoalTask.js';
import { markStaffAIReply } from '../../../core/ai/StaffAIReplyIngress.js';
import { staffScheduleChannelError } from '../../../core/ai/StaffAIScheduleChannel.js';
import type { OpenAIChatManager } from '../../../core/ai/OpenAIChatManager.js';
import { staffReadableChannel } from './ai-tools/channelSearch.js';
import { safeStaffPostBody, staffPostApproval, type PostApproval } from './StaffAIPostAuthorization.js';
import { StaffAIPostJournal, POST_CONTINUATION_MS, type PostTurn, type StaffPostReceipt } from './StaffAIPostJournal.js';
import { discordId, isStaffPostChannel } from './StaffAIPostTarget.js';
import type { StaffQuestionInput, StaffQuestionResult } from './StaffAIQuestionTool.js';
import { staffWithin } from './StaffAITurn.js';

export function registerStaffPostTool(manager: Pick<OpenAIChatManager, 'registerTool'>,
    i: ChatInputCommandInteraction, prompt: string, signal: AbortSignal,
    _question: (input: StaffQuestionInput) => Promise<StaffQuestionResult>,
    onReceipt: (receipt: StaffPostReceipt) => void) {
    manager.registerTool({type:'function',function:{
        name:'post_discord_message',
        description:'依頼者が別途投稿・返信を求めたときに使用。取得済みのchannel_idと本文、返信ならmessage_idを指定する。現在のAI回答を返すだけなら使わない。実際に投稿し、結果を返す。',
        parameters:{type:'object',properties:{
            channel_id:{type:'string',description:'投稿先チャンネルID。省略時は現在のチャンネル。'},
            content:{type:'string',description:'投稿する本文（1500文字以内）。'},
            message_id:{type:'string',description:'返信する元メッセージID。通常の投稿では省略。'},
        },required:['content'],additionalProperties:false},
    }},async args=>{
        const guild = i.guild, guildId = i.guildId;
        if (!guild || !guildId || !await staffWithin(canRunStaffGoal(guild, i.user.id), signal))
            return {ok:false,error:'スタッフ権限がありません。'};
        const channelId = args.channel_id ?? i.channelId;
        const messageId = args.message_id;
        if (typeof channelId !== 'string' || !discordId.test(channelId)
            || messageId !== undefined && (typeof messageId !== 'string' || !discordId.test(messageId)))
            return {ok:false,error:'チャンネルまたはメッセージIDが不正です。'};
        if (!safeStaffPostBody(args.content)) return {ok:false,error:'投稿本文が空、不正、または長すぎます。'};
        const access = await staffWithin(staffReadableChannel(i, channelId), signal);
        if (!access.channel) return {ok:false,error:access.error};
        const destination = {channelId,...(messageId ? {messageId} : {})};
        const channel = access.channel;
        if (!isStaffPostChannel(channel, guildId) || !channel.isSendable()
            || await staffWithin(staffScheduleChannelError(channel,guildId,i.user.id,true),signal))
            return {ok:false,error:'依頼者またはBotに投稿先の送信権限がありません。'};
        if (messageId && !(await staffWithin(channel.messages.fetch({message:messageId,force:true}).catch(()=>null),signal)))
            return {ok:false,error:'返信先メッセージを取得できません。'};
        const journal = new StaffAIPostJournal(guildId,i.channelId,i.user.id);
        await journal.load();
        const keyFor = (text:string) => createHash('sha256').update(JSON.stringify([channelId,messageId,text])).digest('hex');
        const earlier = (key:string) => journal.turns.findLast(row=>row.effectKey===key && row.delivery.status!=='not_sent'
            && (row.delivery.status!=='sent' || Date.now()-row.timestamp<POST_CONTINUATION_MS));
        const receiptResult = (receipt:StaffPostReceipt) => {
            onReceipt(receipt);
            return {ok:true,channel_id:receipt.channelId,message_id:receipt.messageId,
                url:'https://discord.com/channels/'+guildId+'/'+receipt.channelId+'/'+receipt.messageId};
        };
        const duplicate = earlier(keyFor(args.content));
        if (duplicate) return duplicate.delivery.status==='sent' ? receiptResult(duplicate.delivery.receipt)
            : {ok:false,error:'先の投稿結果が不明なため、自動再送しません。'};
        let body: string;
        const literal=staffPostApproval(prompt,guildId,i.channelId,null,false,false)?.literal;
        try {
            body=literal!==undefined&&args.content===literal?literal:publicAnswerText(await writePublicAnswer({request:prompt,
                references:{proposedPost:args.content}}, {signal,
                usageContext:{guildId,purpose:'staff-ai-post-public'}}));
        } catch { return {ok:false,error:'投稿本文を確認できませんでした。投稿していません。'}; }
        if (!safeStaffPostBody(body)) return {ok:false,error:'投稿本文が長すぎるか不正です。'};
        // Publication review does not add a human approval step. Key by the original
        // proposed bytes so a nondeterministic writer cannot defeat duplicate receipts.
        const effectKey=keyFor(args.content);
        const live=await staffWithin(i.client.channels.fetch(channelId,{force:true}).catch(()=>null),signal);
        if (!live || !isStaffPostChannel(live,guildId) || !live.isSendable()
            || await staffWithin(staffScheduleChannelError(live,guildId,i.user.id,true),signal)
            || !await staffWithin(canRunStaffGoal(guild,i.user.id),signal)
            || !(await staffWithin(staffReadableChannel(i,channelId),signal)).channel)
            return {ok:false,error:'投稿先の現在の権限を確認できませんでした。'};
        signal.throwIfAborted();
        const operation=createHash('sha256').update(i.id+effectKey).digest('hex').slice(0,25);
        const verifiedApproval:PostApproval={kind:'new',prompt,destinationText:'',pinned:destination,
            literal:body,reply:messageId?'message':'none',previousChannel:false,poem:false};
        const state:PostTurn={id:operation,operation,timestamp:Date.now(),approval:verifiedApproval,
            destination,effectKey,delivery:{status:'dispatching'}};
        await journal.save(state);
        if (signal.aborted) {
            state.delivery={status:'not_sent'};
            await journal.save(state);
            return {ok:false,error:'投稿を中止しました。'};
        }
        try {
            const sent=await staffWithin<Message>(live.send({content:body,allowedMentions:{parse:[],repliedUser:false},
                nonce:operation,enforceNonce:true,...(messageId?{reply:{messageReference:messageId,failIfNotExists:true}}:{})}),signal);
            if (sent.channelId!==channelId || sent.author.id!==i.client.user?.id || sent.content!==body)
                state.delivery={status:'unknown'};
            else {
                const receipt:StaffPostReceipt={channelId,messageId:sent.id,kind:'text'};
                state.delivery={status:'sent',receipt};
                markStaffAIReply(guildId,channelId,sent.id);
            }
        } catch (error) {
            state.delivery=error instanceof DiscordAPIError&&[400,403,404].includes(error.status)
                ? {status:'not_sent'}:{status:'unknown'};
        }
        await journal.save(state).catch(()=>console.warn('[StaffAI] Post journal reservation retained'));
        return state.delivery.status==='sent' ? receiptResult(state.delivery.receipt)
            : {ok:false,error:state.delivery.status==='unknown'?'Discordの送信結果が不明です。自動再送しません。':'Discordが投稿を拒否しました。'};
    });
}
