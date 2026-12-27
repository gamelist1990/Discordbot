import type { Message } from 'discord.js';

const HOUR=3600000, DAY=24*HOUR, DISCORD_EPOCH=1420070400000;
export type StaffDiscordPeriod={start:number;end:number};
const zoned=/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/u;
function dateArg(v:unknown){
    if(typeof v!=='string'||!zoned.test(v))return NaN;
    const [y,m,d]=v.slice(0,10).split('-').map(Number);
    if(m<1||m>12||d<1||d>new Date(Date.UTC(y,m,0)).getUTCDate()||Number(v.slice(11,13))>23)return NaN;
    return Date.parse(v);
}
export function boundedStaffPeriod(input:{since?:unknown;until?:unknown;hours?:unknown},now=Date.now()):StaffDiscordPeriod|null{
    const end=input.until===undefined?now:dateArg(input.until), hours=input.hours===undefined?48:Number(input.hours);
    if(!Number.isFinite(hours)||hours<1||hours>168||!Number.isFinite(end)||end>now+60_000)return null;
    const start=input.since===undefined?end-hours*HOUR:dateArg(input.since);
    if(!Number.isFinite(start)||start<DISCORD_EPOCH||start>=end||end-start>7*DAY)return null;
    return {start,end};
}
export function staffReplyPeriod(prompt:string,now=Date.now()):StaffDiscordPeriod {
    const m=/(?:過去|直近|この)(?:の)?\s*(\d{1,3})\s*(時間|日)(?:間)?/u.exec(prompt.normalize('NFKC'));
    if(m) return {start:now-Math.max(1,Math.min(168,Number(m[1])*(m[2]==='日'?24:1)))*HOUR,end:now};
    const today=Math.floor((now+9*HOUR)/DAY)*DAY-9*HOUR;
    if(/昨日(?:の|に)/u.test(prompt))return {start:today-DAY,end:today};
    if(/今日(?:の|に)/u.test(prompt))return {start:today,end:now};
    return {start:now-48*HOUR,end:now};
}
type Reader={messages:{fetch:(options:{limit:number;before?:string})=>Promise<Map<string,Message>>}};
export async function readStaffDiscordPeriod(channel:Reader,period:StaffDiscordPeriod,maxScan=150) {
    const seen=new Set<string>();
    const matches:Message[]=[];
    const budget=Math.max(1,Math.min(150,maxScan));
    let scanned=0,complete=false;
    // Jump directly to the end of a historical interval, without reading newer messages.
    let before=period.end<Date.now()-60_000?
        ((BigInt(Math.trunc(period.end)-DISCORD_EPOCH))<<22n).toString():undefined;
    while(scanned<budget){
        const limit=Math.min(50,budget-scanned);
        const page=[...(await channel.messages.fetch({limit,...(before?{before}:{})})).values()]
            .sort((a,b)=>b.createdTimestamp-a.createdTimestamp||b.id.localeCompare(a.id));
        if(!page.length){complete=true;break;}
        for(const m of page){
            if(seen.has(m.id))continue;
            seen.add(m.id);scanned++;
            if(m.createdTimestamp<period.start){complete=true;break;}
            if(m.createdTimestamp<period.end)matches.push(m);
        }
        const last=page.at(-1)!.id;
        if(complete||page.length<limit){complete=true;break;}
        if(last===before)break;
        before=last;
    }
    return {messages:matches,scanned,complete};
}
export function isStaffPoemCandidate(text:string):boolean {
    const clean=text.trim();
    if(clean.length<24||clean.length>1800||/(?:https?:\/\/|<@|^\s*(?:以下|了解|確認|投稿しました)|^(?:-#|⏳|💭|⚠️))/iu.test(clean))return false;
    const lines=clean.split(/\r?\n/u).filter(l=>l.trim());
    const prose=clean.split(/\r?\n\s*\r?\n/u).filter(x=>x.trim());
    // Accept short-line poetry as well as reflective prose in paragraphs.
    return lines.length>=3&&(lines.every(l=>l.trim().length<=75)||prose.length>=3&&clean.length>=110);
}
