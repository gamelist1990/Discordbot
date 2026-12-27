import { writePublicAnswer, summarizeWorkerFindings } from './PublicAnswerWriter.js';
import { staffAILocalNow } from './StaffAITimeContext.js';
import { publicAnswerText } from './PublicAnswerBoundary.js';
import { PermissionLevel } from '../../web/types/permission.js';
import { determineGuildPermissionLevel, type GuildAccessSettings } from '../permissions/GuildAccess.js';
import { database } from '../persistence/Database.js';
import { fetchStructuredWebSearch } from '../ChatAIChannel/tools/webSearchBing.js';
import type { Guild } from 'discord.js';

/** Deliberately match the /staff command's policy, but do not trust cached membership/roles. */
export async function canRunStaffGoal(guild:Guild,userId:string):Promise<boolean>{
    const member=await guild.members.fetch({user:userId,force:true}).catch(()=>null);
    if(!member)return false;
    const settings=await database.get<GuildAccessSettings|null>(guild.id,`Guild/${guild.id}/settings`,null);
    return determineGuildPermissionLevel(userId,guild.ownerId,member,settings)>=PermissionLevel.STAFF;
}
export type StaffGoalKind='announcement'|'research';
const MAX_FUTURE=30*86_400_000;

/** YYYY-MM-DD HH:mm is explicitly JST; ISO requires its own explicit offset. */
export function parseStaffGoalTime(value:string):string|null{
    const match=/^(\d{4})-(\d\d)-(\d\d)([ T])(\d\d):(\d\d)(?::(\d\d)(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)?$/u.exec(value.trim());
    if(!match)return null;
    const [,year,month,day,separator,hour,minute,second='00',fraction='',offset]=match;
    if(Number(year)<2000||Number(month)<1||Number(month)>12||Number(day)<1
        ||Number(day)>new Date(Date.UTC(Number(year),Number(month),0)).getUTCDate()
        ||Number(hour)>23||Number(minute)>59||Number(second)>59||(!offset&&separator==='T')
        ||(offset&&offset!=='Z'&&(Number(offset.slice(1,3))>14||Number(offset.slice(4))>59
            ||(Number(offset.slice(1,3))===14&&Number(offset.slice(4))!==0))))return null;
    const time=Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}${offset??'+09:00'}`);
    return Number.isFinite(time)?new Date(time).toISOString():null;
}

export function validateStaffGoal(kind:StaffGoalKind,text:string,runAt:string,now:number):string|null{
    const t=Date.parse(runAt);
    if(!Number.isFinite(t)||t<=now||t>now+MAX_FUTURE)return '予約時刻は今から30日以内の未来を指定してください。';
    if(!text.trim()||text.length>(kind==='announcement'?1900:300))return kind==='announcement'
        ?'投稿本文は1〜1900文字で指定してください。':'公開検索のキーワード・調査テーマは1〜300文字で指定してください。';
    if(kind==='research'&&(/[\r\n]/u.test(text)||/https?:\/\/|<@|<#|\b(?:api[_ -]?key|password|token|secret)\s*[:=]|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu.test(text))) {
        return '調査テーマには公開検索用のキーワードだけを指定してください。URL・メンション・認証情報は送れません。';
    }
    return null;
}

const safeText=(value:unknown,n:number)=>String(value??'').replace(/[\u0000-\u001f\u007f<>@]/gu,' ').trim().slice(0,n);


/** An independent bounded read-only search, followed by one tool-free summary. */
export async function runStaffResearchGoal(query:string,guildId:string,
    search=fetchStructuredWebSearch):Promise<string>{
    const now=staffAILocalNow();
    const data=await search({query,count:5,country:'JP',language:'ja-JP',safe_search:true,read_pages:true});
    if(typeof data==='string')return '予約した公開検索に接続できなかったため、確認できませんでした。';
    const refs:{title:string;snippet:string;url:string}[]=[];
    for(const row of data.results){
        if(refs.length===4)break;
        if(typeof row?.url!=='string'||typeof row?.title!=='string'||row.url.length>350)continue;
        try{
            const url=new URL(row.url);
            if(!['http:','https:'].includes(url.protocol)||url.username||url.password||/[<>\s]/u.test(url.href)
                ||refs.some(x=>x.url===url.href))continue;
            const title=safeText(row.title,100),snippet=safeText(row.snippet,470);
            if(title&&refs.reduce((n,r)=>n+r.title.length+r.url.length+15,0)+title.length+url.href.length+15<=1120)refs.push({title,snippet,url:url.href});
        }catch{}
    }
    if(!refs.length)return data.errors?.length
        ?'予約した公開検索で検索元のエラーが発生し、確認できる出典がありませんでした。'
        :'予約した公開検索では一致する出典が見つかりませんでした。';
    const links=refs.map((r,i)=>`[${i+1}] ${r.title.replace(/https?:\/\/\S+/gu,'')}: <${r.url}>`).join('\n');
    let summary='';
    try{
        const signal=AbortSignal.timeout(45_000);
        const findings=await summarizeWorkerFindings({request:query,now},[{name:'web_search',output:refs}],
            {signal,usageContext:{guildId,purpose:'staff-ai-research-worker'}});
        summary=publicAnswerText(await writePublicAnswer({request:query,now,findings,
            references:{unverifiedSearchSnippets:refs.map((r,i)=>({number:i+1,title:r.title,snippet:r.snippet}))},
        },{signal,maxTokens:8192,
            usageContext:{guildId,purpose:'staff-ai-scheduled-research'}}));
        summary=summary.replace(/https?:\/\/[^\s)]+/gu,'').replace(/<[@#][^>]*>|@[\w-]+/gu,'').trim().slice(0,650);
    }catch{}
    return ['公開検索の結果（本文ではなく検索スニペットを参照）',
        summary||'要約は作れなかったため、確認できた出典だけを載せます。',links].join('\n\n');
}
