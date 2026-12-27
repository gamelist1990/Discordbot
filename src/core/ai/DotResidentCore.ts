import { parseForecast, weatherLocation, resolveResidentWeather, type WeatherRequest } from './ResidentPublicData.js';
export type DotLine = { user: string; answer: string; at: number; userId?:string; answerId?:string; weather?:{day:0|1;location:string} };
export type DotRoom = { last: number; notes: string[]; turns: DotLine[]; weatherPending?: {at:number;day:0|1}; lastWeather?: {at:number;location:string;day?:0|1} };
export type DotAccount = { seen: Record<string, number>; rooms: Record<string, DotRoom> };
export type DotEvent = { guildId: string; channelId: string; actorId: string; messageId: string; text: string; receivedAt: number; replyToId?:string };
export type DotIntent =
    | {kind:'chat';text:string}
    | {kind:'remember';text:string} | {kind:'search';text:string}
    | {kind:'forget'} | {kind:'status'} | {kind:'schedule-list'}
    | {kind:'remind';text:string;delay:number;repeatMs?:number}
    | {kind:'schedule-cancel';id:string}
    | {kind:'weather';query:WeatherRequest}
    | {kind:'time'}
    | {kind:'invalid-reminder'}
    | {kind:'search-followup'};
export type DotDependencies = {
    load(event:DotEvent):Promise<DotAccount|null>;
    save(event:DotEvent,state:DotAccount):Promise<void>;
    allowed(event:DotEvent):Promise<boolean>;
    reply(event:DotEvent,text:string):Promise<boolean|{answerId?:string}>;
    generate(event:DotEvent,room:DotRoom,text:string,signal:AbortSignal):Promise<string|{answer:string;weather?:DotLine['weather'];transient?:boolean}>;
    clearCompute?(event:DotEvent):void;
    weather?(event:DotEvent,query:WeatherRequest):Promise<string>;
    search?(event:DotEvent,query:string):Promise<string>;
    recentTopic?(event:DotEvent):Promise<string|null>;
    schedule(event:DotEvent,intent:Extract<DotIntent,{kind:'remind'|'schedule-cancel'}>|{kind:'schedule-list'}):Promise<string>;
    now?:()=>number;
};

const day=86_400_000;
const maxNotes=8;
export const DOT_SESSION_TTL=day;
export function nextDotReminderAt(previous:string,now:number,repeatMs:number|undefined):string|null {
    if(repeatMs!==day&&repeatMs!==7*day)return null;
    const old=Date.parse(previous);
    if(!Number.isFinite(old)||!Number.isFinite(now))return null;
    return new Date(old+repeatMs*Math.max(1,Math.floor((now-old)/repeatMs)+1)).toISOString();
}
const validId=(value:string)=>/^\d{17,20}$/u.test(value);
export function dotResidentCall(text:string,botId:string,mentioned:boolean,replied:boolean):string|null {
    const tagged=validId(botId)?new RegExp('<@!?'+botId+'>','gu'):null;
    const plain=tagged?text.replace(tagged,'').trim():text.trim();
    const name=/^(?:dot|ドット|どっと)(?:さん|ちゃん|くん)?(?=$|[\s、,：:！!？?])\s*[、,：:！!？?]?\s*/iu.exec(plain);
    if (!mentioned && !replied && !name) return null;
    const result=name?plain.slice(name[0].length).trim():plain;
    // A bare name, quote-only message or stray emoji never sends a model request.
    return result && result.length<=6000?result:null;
}
export function parseDotResidentIntent(text:string):DotIntent {
    const t=text.trim();
    const memory=/^(?:覚えて|メモして|remember)\s*[:：]\s*(.+)$/isu.exec(t);
    if(memory) return {kind:'remember',text:memory[1].trim().slice(0,320)};
    const search=/^(?:検索|search)\s*[:：]\s*(.{1,180})$/isu.exec(t);
    if(search)return {kind:'search',text:search[1].trim()};
    if(/^(?:会話を忘れて|記憶を消して|メモを消して|forget)$/iu.test(t)) return {kind:'forget'};
    if(/^(?:ヘルプ|状態|help|status)$/iu.test(t))return {kind:'status'};
    if(/^(?:予定一覧|リマインダー一覧|予定を見せて)$/u.test(t))return {kind:'schedule-list'};
    const cancel=/^予定(?:を)?(?:取消|取り消し|キャンセル)\s+([0-9a-f]{25})$/u.exec(t);
    if(cancel)return {kind:'schedule-cancel',id:cancel[1]};
    const recurring=/^(毎日)\s*(\d{1,2})[時:：](?:(\d{1,2})分?)?\s*に\s*(.*?)\s*(?:と)?リマインド(?:して)?[。！!]?$/su.exec(t);
    if(recurring){
        const h=Number(recurring[2]), minute=Number(recurring[3]??0), payload=recurring[4].trim();
        if(h>23||minute>59||!payload||payload.length>350)return {kind:'invalid-reminder'};
        const jst=9*3_600_000, now=Date.now();
        let target=Math.floor((now+jst)/day)*day-jst+(h*60+minute)*60_000;
        if(target<=now)target+=day;
        return {kind:'remind',text:payload,delay:target-now,repeatMs:day};
    }
    const reminder=/^(\d{1,5})\s*(分|時間|日)後に\s*(.*?)\s*(?:と)?リマインド(?:して)?[。！!]?$/su.exec(t);
    if(reminder) {
        const delay=Number(reminder[1]) * ({分:60_000,時間:3_600_000,日:day}[reminder[2]] ?? 0);
        const payload=reminder[3].trim();
        return delay>=60_000&&delay<=30*day&&payload.length>0&&payload.length<=350
            ?{kind:'remind',text:payload,delay}:{kind:'invalid-reminder'};
    }
    if(/(?:リマインド(?:して|お願い)|通知して)[。！!]?$/u.test(t))return {kind:'invalid-reminder'};
    const weather=parseForecast(t);
    if(weather)return {kind:'weather',query:weather};
    if(/^(?:いま|今)?(?:日本の|日本時間の)?(?:時刻|時間|何時)(?:を|かな|教えて|ですか|？|\?|[。！!])*$/u.test(t))
        return {kind:'time'};
    if(/^(?:(?:いや|じゃあ|なら|じゃ|お願い)[、,\s]*)?(?:(?:それ|これ|さっきの(?:件)?)を?)?(?:検索して|調べて|確認して|ググって)(?:くれん|くれる|ほしい|ください|お願い)?[？?。！!〜\s]*$/u.test(t))
        return {kind:'search-followup'};
    // Never send private/discussion-history lookup requests to public search.
    if(!/(?:Discord|この(?:サーバー|チャンネル|会話)|鯖内|過去ログ|メッセージ履歴).{0,18}(?:検索|調べ|探)/iu.test(t)){
        const explicit=/(?:検索|調べ|探し|調査).{0,8}(?:して|てくれ|てほしい|てください|お願い|ちょうだい)/u.test(t)
            || /(?:ググって|検索して|調べて|探して|調査して)/u.test(t);
        const fresh=/(?:今日|最新|最近|直近|今週|新着|速報).{0,30}(?:ニュース|正式発表)/u.test(t)
            && /(?:教えて|知りたい|まとめて|何か|ある[？?]?$)/u.test(t);
        const query=explicit||fresh?t.slice(0,350):null;
        if(query){
            const cleaned=query.replace(/^(?:ねえ|ねぇ|ねね|あのね)[、,\s]*/u,'')
                .replace(/^検索(?:でさ|で|して)[、,\s]*/u,'')
                .replace(/(?:を)?(?:調べて(?:くれん|くれる|ほしい|ください)?|検索して(?:くれん|くれる|ほしい|ください)?|教えて(?:くれん|くれる|ほしい|ください)?)[？?。！!\s]*$/u,'')
                .trim();
            return {kind:'search',text:/^(?:ニュース|今日のニュース|最新ニュース)$/u.test(cleaned)
                ?'今日の日本の主要ニュース 最新':(cleaned||query).slice(0,220)};
        }
    }
    return {kind:'chat',text:t};
}
function trimmed(value:DotAccount|null,now:number):DotAccount {
    const s:DotAccount={seen:{},rooms:{}};
    if(!value)return s;
    for (const [id,date] of Object.entries(value.seen??{}).filter(([id,t])=>validId(id)&&Number.isFinite(t)&&t>=now-day).sort((a,b)=>b[1]-a[1]).slice(0,64)) {
        s.seen[id]=date;
    }
    for (const [id,r] of Object.entries(value.rooms??{}).filter(([id,r])=>validId(id)&&r&&Number.isFinite(r.last)).sort((a,b)=>b[1].last-a[1].last).slice(0,7)) {
        const notes=Array.isArray(r.notes)?r.notes.filter(x=>typeof x==='string').slice(-maxNotes).map(x=>x.slice(0,320)):[];
        const turns=(Array.isArray(r.turns)?r.turns:[]).filter(x=>x&&x.at>=now-day&&typeof x.user==='string'&&typeof x.answer==='string').slice(-6)
            .map(x=>({at:x.at,user:x.user.slice(0,1200),answer:x.answer.slice(0,1000),
                    userId:typeof x.userId==='string'&&validId(x.userId)?x.userId:undefined,
                    answerId:typeof x.answerId==='string'&&validId(x.answerId)?x.answerId:undefined,
                    weather:x.weather&&typeof x.weather.location==='string'&&weatherLocation(x.weather.location)
                        &&(x.weather.day===0||x.weather.day===1)?x.weather:undefined}));
        const follow=r.weatherPending;
        const weatherPending=follow&&follow.at>=now-5*60_000&&(follow.day===0||follow.day===1)?follow:undefined;
        const last=r.lastWeather;
        const lastWeather=last&&last.at>=now-12*60_000&&weatherLocation(last.location)?last:undefined;
        if(notes.length||turns.length||weatherPending||lastWeather)
            s.rooms[id]={last:r.last,notes,turns,weatherPending,lastWeather};
    }
    return s;
}

export class DotResident {
    private active=new Set<string>();
    private queue: {key:string;event:DotEvent;done:(v:'done'|'failed')=>void}[]=[];
    private queuedIds=new Set<string>();
    constructor(private readonly d:DotDependencies, private readonly parallel=2, private readonly maxQueue=12) {}

    enqueue(event:DotEvent):Promise<'done'|'failed'|'busy'|'duplicate'|'ignored'> {
        if(![event.guildId,event.channelId,event.actorId,event.messageId].every(validId)
          || !event.text.trim() || event.text.length>6000)return Promise.resolve('ignored');
        const key=event.guildId+'/'+event.actorId;
        if(this.queuedIds.has(event.messageId))return Promise.resolve('duplicate');
        if(this.queue.length>=this.maxQueue||this.queue.filter(j=>j.key===key).length>=2)return Promise.resolve('busy');
        return new Promise(done=>{
            this.queuedIds.add(event.messageId);
            this.queue.push({event,key,done});
            this.drain();
        });
    }

    private drain():void {
        while(this.active.size<this.parallel) {
            const index=this.queue.findIndex(j=>!this.active.has(j.key));
            if(index<0)return;
            const [job]=this.queue.splice(index,1);
            this.active.add(job.key);
            void this.run(job.event).then(()=>job.done('done'),()=>job.done('failed')).finally(()=>{
                this.active.delete(job.key);
                this.queuedIds.delete(job.event.messageId);
                this.drain();
            });
        }
    }

    private async run(event:DotEvent):Promise<void> {
        const now=this.d.now?.()??Date.now();
        if(now-event.receivedAt>45_000||!await this.d.allowed(event))return;
        const state=trimmed(await this.d.load(event),now);
        if(state.seen[event.messageId]!==undefined)return;
        // Claim the Discord event before invoking a model or writing a reminder.
        // An unknown send result never triggers an automatic duplicate.
        state.seen[event.messageId]=now;
        await this.d.save(event,state);
        const room=state.rooms[event.channelId]??{last:now,notes:[],turns:[]};
        let intent=parseDotResidentIntent(event.text);
        if(intent.kind==='chat'||intent.kind==='weather'){
            const quoted=event.replyToId?room.turns.find(t=>t.answerId===event.replyToId||t.userId===event.replyToId):undefined;
            const quotedForecast=quoted&&quoted.at>=now-12*60_000?quoted.weather:undefined;
            const forecast=resolveResidentWeather(event.text,{
                pending:quotedForecast?undefined:room.weatherPending,
                resolved:quotedForecast??(!event.replyToId?room.lastWeather:undefined),
            });
            if(forecast)intent={kind:'weather',query:forecast};
        }
        let searchTopic:string|null=null;
        if(intent.kind==='search-followup'){
            // Only the requester's own prior words from this conversation can
            // become a public query. Never send the raw phrase "いや調べて".
            const recent=await this.d.recentTopic?.(event);
            const prior=room.turns.at(-1);
            const previous=prior&&prior.at>=now-3*60_000?prior.user:undefined;
            const candidate=recent||previous||'';
            const forecast=parseForecast(candidate);
            if(forecast?.location)intent={kind:'weather',query:forecast};
            else if(/(?:今日|明日|今朝|今夜).{0,18}(?:雨|雪|天気|降水確率)/u.test(candidate))
                intent={kind:'weather',query:{day:/明日/u.test(candidate)?1:0}};
            else if(parseDotResidentIntent(candidate).kind==='search')
                intent=parseDotResidentIntent(candidate);
            else if(parseDotResidentIntent(candidate).kind==='chat'&&candidate.length>=5&&candidate.length<=180&&
                !/(?:https?:|@|パスワード|トークン|API.?キー|秘密|個人情報|過去ログ|チャンネル履歴)/iu.test(candidate)&&
                !/^(?:ふむ|なるほど|ありがとう|そう|そっか|了解)/u.test(candidate))
                searchTopic=candidate.trim().slice(0,180);
        }
        let answer:string, completedWeather:DotLine['weather'], transient=false;
        switch(intent.kind) {
            case 'status':
                answer='呼ぶと返信する常駐アシスタント。会話はこのチャンネルとあなたの組み合わせで分けるよ。\n「覚えて: …」「会話を忘れて」「10分後に水を飲むとリマインドして」「毎日9時に…とリマインドして」「予定一覧」「検索: …」が使える。';
                break;
            case 'forget':
                this.d.clearCompute?.(event);
                delete state.rooms[event.channelId];
                await this.d.save(event,state);
                answer='このチャンネルでのあなたの会話とメモを消したよ。予約は「予定一覧」で確認できる。';
                break;
            case 'remember':
                room.notes=[...room.notes.filter(x=>x!==intent.text),intent.text].slice(-maxNotes);
                state.rooms[event.channelId]={...room,last:now};
                await this.d.save(event,state);
                answer='このチャンネルで、あなたへの返信にだけ使うメモとして保存したよ。';
                break;
            case 'time':
                answer='日本時間で '+new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'full',timeStyle:'short'}).format(now)+' だよ。';
                break;
            case 'weather':
                if(!await this.d.allowed(event))return;
                if(!intent.query.location){
                    room.weatherPending={at:now,day:intent.query.day};
                    room.last=now;
                    state.rooms[event.channelId]=room;
                    await this.d.save(event,state);
                    answer='どこの天気？ 市区町村を教えて。';
                }else{
                    if(!this.d.weather){answer='今は天気APIを使えないよ。';break;}
                    answer=await this.d.weather(event,intent.query);
                    if(!await this.d.allowed(event))return;
                    if(answer.includes('現地時間')&&answer.includes('Open-Meteo')){
                        delete room.weatherPending;
                        completedWeather={location:intent.query.location,day:intent.query.day};
                        room.lastWeather={at:now,...completedWeather};
                    }else if(!room.weatherPending||room.weatherPending.day!==intent.query.day){
                        room.weatherPending={at:now,day:intent.query.day};
                    }
                    room.last=now;
                    state.rooms[event.channelId]=room;
                    await this.d.save(event,state);
                }
                break;
            case 'search-followup':
                if(!await this.d.allowed(event))return;
                answer=searchTopic&&this.d.search?await this.d.search(event,searchTopic):'何について調べようか？ キーワードを教えて。';
                break;
            case 'search':
                if(!await this.d.allowed(event))return;
                answer=this.d.search?await this.d.search(event,intent.text):'検索は利用できないよ。';
                break;
            case 'invalid-reminder':
                answer='1分〜30日後、または毎日の時刻（日本時間）を指定してね。例：10分後に水を飲むとリマインドして／毎日9時に予定を確認するとリマインドして';
                break;
            case 'remind': case 'schedule-list': case 'schedule-cancel':
                if(!await this.d.allowed(event))return;
                answer=await this.d.schedule(event,intent);
                break;
            case 'chat':{
                const generated=await this.d.generate(event,structuredClone(room),intent.text,AbortSignal.timeout(45_000));
                answer=(typeof generated==='string'?generated:generated.answer).trim();
                transient=typeof generated==='object'&&generated.transient===true;
                if(!answer)answer='今回は回答本文が返らなかった。もう一度呼んでみて。';
                if(typeof generated==='object'&&generated.weather){
                    completedWeather=generated.weather;
                    room.lastWeather={at:now,...completedWeather};
                }
                break;
            }
        }
        if(!await this.d.allowed(event))return;
        answer=answer.slice(0,1750);
        const delivered=await this.d.reply(event,answer);
        if(delivered&&!transient&&['chat','weather','search','search-followup','time'].includes(intent.kind)){
            const answerId=typeof delivered==='object'?delivered.answerId:undefined;
            room.turns=[...room.turns,{user:event.text.slice(0,1200),answer:answer.slice(0,1000),at:now,userId:event.messageId,answerId,weather:completedWeather}].slice(-6);
            state.rooms[event.channelId]={...room,last:now};
            // Recheck in case a user revoked permission while awaiting Discord.
            if(await this.d.allowed(event)) await this.d.save(event,state);
        }
    }
}
