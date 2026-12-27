type Pulse = {count:number; casual:number; polite:number; playful:number; emoji:number; short:number};
type Sample = {revision:number; expires:number; next:number; members:Map<string,Pulse>; lastId:string};
type Snapshot = {learningEnabled:boolean;learningRevision:number};
const hour=3_600_000;
const pulse=():Pulse=>({count:0,casual:0,polite:0,playful:0,emoji:0,short:0});

export class ResidentAtmosphere {
    private readonly guilds=new Map<string,Sample>();
    constructor(private readonly load:(guild:string)=>Promise<Snapshot>,
        private readonly store:(guild:string,revision:number,summary:string,count:number,last:string)=>Promise<unknown>,
        private readonly minSamples=18, private readonly interval=20*60_000) {}

    forget(guild:string,actor:string):void {
        this.guilds.get(guild)?.members.delete(actor);
    }

    async observe(guild:string,actor:string,id:string,input:string,stillAllowed:()=>boolean,now=Date.now()):Promise<void> {
        const text=input.trim();
        if(text.length<2||text.length>600||/^(?:\p{P}|\p{S}){1,4}/u.test(text)||
          /https?:\/\/|<[@#]/u.test(text))return;
        const prefs=await this.load(guild);
        if(!prefs.learningEnabled){
            this.guilds.delete(guild);
            return;
        }
        if(!stillAllowed())return;
        let s=this.guilds.get(guild);
        if(!s||s.revision!==prefs.learningRevision||s.expires<=now){
            if(this.guilds.size>=80&&!this.guilds.has(guild))this.guilds.delete(this.guilds.keys().next().value!);
            s={revision:prefs.learningRevision,expires:now+hour,next:s?.next??0,members:new Map(),lastId:id};
            this.guilds.set(guild,s);
        }
        if(!s.members.has(actor)&&s.members.size>=60)return;
        const p=s.members.get(actor)??pulse();
        if(p.count>=10)return;
        p.count++;
        p.casual+=Number(/(?:やん|だよ|だね|じゃん|なんよ|マジ|わかる|いいね|ども|っす)/u.test(text));
        p.polite+=Number(/(?:です|ます|でしょう|でした|ください|ございます)[。！？!？\s]*$/u.test(text));
        p.playful+=Number(/(?:ｗ+(?=[\p{Extended_Pictographic}\s]|$)|ww+|（笑）|笑[。！？!？\s]*$|草[。！？!？\s]*$)/iu.test(text));
        p.emoji+=Number(/\p{Extended_Pictographic}|<a?:[\w-]+:\d+>/u.test(text));
        p.short+=Number(Array.from(text).length<=50);
        s.members.set(actor,p); s.lastId=id;
        if(s.members.size<3||s.next>now)return;
        const total=pulse();
        for(const m of s.members.values())for(const key of Object.keys(total) as Array<keyof Pulse>)total[key]+=m[key];
        if(total.count<this.minSamples)return;
        const tone=total.casual>total.polite*1.35&&total.casual>=3?'親しみのあるくだけた日本語'
            :total.polite>total.casual*1.35&&total.polite>=3?'丁寧だが堅すぎない日本語':'親しみのある自然な日本語';
        const humor=total.playful>=total.count*.18?'軽いボケや短いツッコミが時々混じる':'冗談は控えめ';
        const emoji=total.emoji>=total.count*.2?'場面に合わせて少量の絵文字を使う':'絵文字は少なめ';
        const length=total.short>=total.count*.60?'短い相づちや一言が多い':'必要に応じて短い説明を添える';
        // No transcripts, URLs, author IDs or snippets are saved to personality.
        s.next=now+this.interval;
        s.members.clear();
        await this.store(guild,s.revision,
            '公開チャットの集計傾向（個人の発言・好みではない）: '+[tone,humor,emoji,length].join('。')+'。',total.count,s.lastId);
    }
}
