import { ChannelType, MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { canRunStaffGoal, parseStaffGoalTime, validateStaffGoal } from '../../../core/ai/StaffAIGoalTask.js';
import { loadStaffSchedules, newStaffSchedule, saveStaffSchedules, withStaffScheduleLock, type StaffAISchedule } from '../../../core/ai/StaffAIScheduler.js';
import { staffScheduleChannelError } from '../../../core/ai/StaffAIScheduleChannel.js';

/** Recognize a purely informational question, not permission to schedule anything. */
export function isStaffTaskCapabilityQuestion(input: string | null | undefined): boolean {
    const q = input?.normalize('NFKC').trim().replace(/\s+/gu, ' ') ?? '';
    const subject = '(?:予約タスク|タスクツール|予約機能|タスク機能|スケジュール機能)';
    const what = '(?:何ができる|何できる|何ができます|何ですか|何|とは|の使い方(?:を教えて)?|できること(?:を教えて)?)';
    return new RegExp('^(?:/staff ai(?:の| )|staff aiの)?' + subject + '(?:では|で|は|って)?' +
        what + '(?:の|んですか|か|のですか)?[?。！!]*$', 'iu').test(q);
}

export function addStaffGoalOptions(builder:any){
    return builder.addStringOption((o:any)=>o.setName('task_action').setDescription('指定日時のタスクを作成・確認・取り消す').addChoices(
        {name:'本文を投稿・アナウンス',value:'post'},{name:'公開Web検索・報告',value:'research'},
        {name:'自分のタスク一覧',value:'list'},{name:'タスクを取り消す',value:'cancel'}))
        .addStringOption((o:any)=>o.setName('task_at').setDescription('投稿・調査の実行日時：YYYY-MM-DD HH:mm（日本時間）').setMaxLength(35))
        .addChannelOption((o:any)=>o.setName('task_channel').setDescription('投稿または調査結果の送信先（作成時は必須）').addChannelTypes(
            ChannelType.GuildText,ChannelType.GuildAnnouncement,ChannelType.PublicThread,ChannelType.PrivateThread,ChannelType.AnnouncementThread))
        .addStringOption((o:any)=>o.setName('task_text').setDescription('投稿本文、または公開調査テーマ').setMaxLength(1900))
        .addStringOption((o:any)=>o.setName('task_id').setDescription('取り消すタスクID（一覧で確認）').setMaxLength(25));
}

function statusOf(task:StaffAISchedule):string{
    if(task.status==='sent')return '完了';
    if(task.status==='pending')return '待機中'+(task.attempts?'（再試行待ち）':'');
    if(task.status==='dispatching'||task.status==='delivery_unknown')return '送信結果未確認（自動再送なし）';
    if(task.terminalReason==='permissions')return '中止（スタッフまたは送信権限を失いました）';
    return '失敗';
}

export async function handleStaffGoalOptions(i:ChatInputCommandInteraction):Promise<boolean>{
    const action=i.options.getString('task_action');
    const at=i.options.getString('task_at'),text=i.options.getString('task_text'),id=i.options.getString('task_id');
    const channelId=i.options.getChannel('task_channel')?.id;
    if(!action&&!at&&!text&&!id&&!channelId)return false;
    const allowedMentions={parse:[] as never[],users:[],roles:[],repliedUser:false};
    await i.deferReply({flags:MessageFlags.Ephemeral});
    const edit=(content:string)=>i.editReply({content,allowedMentions});
    if(!i.guild||!i.guildId){await edit('この機能はサーバー内限定です。');return true;}
    const guild=i.guild,user=i.user.id;
    try{
        if(!await canRunStaffGoal(guild,user)){await edit('このサーバーのスタッフ権限が必要です。');return true;}
        if(!action){await edit('task_action で作成・一覧・取消のいずれかを指定してください。');return true;}
        if(i.options.getString('prompt')||i.options.getString('settings')||i.options.getAttachment('attachment')
            ||i.options.getString('reply_to')||i.options.getString('system_prompt')||i.options.getBoolean('export_dataset')
            ||i.options.getBoolean('safety')!==null){
            await edit('タスク操作と通常のAI質問・設定変更は、別々のコマンドで実行してください。');return true;
        }
        if(action==='list'||action==='cancel'){
            if(at||text||channelId){await edit('一覧・取消には実行時刻・本文・送信先を指定しないでください。');return true;}
            await edit(await withStaffScheduleLock(guild.id,async()=>{
                const records=await loadStaffSchedules(guild.id);
                const own=records.filter(r=>r.goal&&r.userId===user);
                if(action==='cancel'){
                    if(!id||!/^[0-9a-f]{25}$/u.test(id))return 'task_id に一覧のIDを指定してください。';
                    const task=own.find(r=>r.id===id);
                    if(!task)return '自分のタスクにそのIDはありません。';
                    if(task.status!=='pending')return `取り消せません。タスクの状態：${statusOf(task)}。`;
                    await saveStaffSchedules(guild.id,records.filter(r=>r.id!==id));
                    return `タスク \`${id}\` を取り消しました。`;
                }
                if(id)return '一覧では task_id は不要です。';
                if(!own.length)return '自分の予約タスクはありません。';
                const pending=own.filter(r=>r.status==='pending').sort((a,b)=>a.runAt.localeCompare(b.runAt));
                const history=own.filter(r=>r.status!=='pending').reverse();
                const display=[...pending,...history].slice(0,12);
                return '自分のタスク'+(own.length>display.length?`（${display.length}/${own.length}件表示）`:'')+'\n'+display.map(r=>
                    `${r.goal==='announcement'?'投稿':'調査'} · ${statusOf(r)} · <t:${Math.floor(Date.parse(r.runAt)/1000)}:f> · <#${r.channelId}> · \`${r.id}\``).join('\n');
            }));
            return true;
        }
        if(!['post','research'].includes(action)||id||!channelId||!text||!at){
            await edit('タスク作成には task_action、task_at、task_channel、task_text を指定してください。');return true;
        }
        const runAt=parseStaffGoalTime(at);
        if(!runAt){await edit('日時は YYYY-MM-DD HH:mm（日本時間）またはタイムゾーン付きISO形式で指定してください。');return true;}
        const goal=action==='post'?'announcement':'research';
        const work=validateStaffGoal(goal,text,runAt,Date.now());
        if(work){await edit(work);return true;}
        const channel=await i.client.channels.fetch(channelId,{force:true});
        const error=await staffScheduleChannelError(channel,guild.id,user,true);
        if(error){await edit(error);return true;}
        await edit(await withStaffScheduleLock(guild.id,async()=>{
            if(!await canRunStaffGoal(guild,user))return 'このサーバーのスタッフ権限が必要です。';
            const records=await loadStaffSchedules(guild.id);
            const same=records.find(r=>r.status==='pending'&&r.userId===user&&r.channelId===channelId&&r.runAt===runAt&&r.goal===goal
                &&(goal==='announcement'?r.message:r.task)===text);
            if(same)return `同じタスクがすでにあります：\`${same.id}\`。`;
            if(records.filter(r=>r.goal&&r.status==='pending'&&r.userId===user).length>=20
                ||records.filter(r=>r.goal&&r.status==='pending').length>=100)return '保留中のタスクが上限に達しました。';
            const task=newStaffSchedule({guildId:guild.id,channelId,userId:user},goal==='announcement'?text:'公開検索の報告',runAt);
            task.goal=goal;
            if(goal==='research')task.task=text;
            await saveStaffSchedules(guild.id,[...records,task]);
            const stamp=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'}).format(new Date(runAt));
            return `${goal==='announcement'?'投稿':'公開調査'}を予約しました。\n日時：${stamp} JST\n送信先：<#${channelId}>（通知メンションなし）\nID：\`${task.id}\``;
        }));
    }catch{
        await edit('タスク処理に失敗しました。保存結果が不明な場合は task_action:list で確認してから再試行してください。');
    }
    return true;
}
