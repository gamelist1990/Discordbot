import type {DotLine} from './DotResidentCore.js';
export interface ResidentContextLine {
    id:string; guildId:string|null; channelId:string; authorId:string; bot:boolean;
    system:boolean; at:number; text:string; replyToId?:string;
}
const horizon=5*60_000;
const asText=(text:string,cap:number)=>text.replace(/https?:\/\/\S+/gu,'[リンク]').replace(/[\u0000-\u001f\u007f]+/gu,' ').trim().slice(0,cap);
function before(line:ResidentContextLine,current:ResidentContextLine):boolean{
    return line.at<current.at||(line.at===current.at&&line.id.length===current.id.length&&line.id<current.id);
}
export function recentRequesterTopic(current:ResidentContextLine,reference:ResidentContextLine|undefined,
    nearby:Iterable<ResidentContextLine>,muted:(actor:string)=>boolean):string|null{
    if(muted(current.authorId))return null;
    const pivot=reference&&reference.guildId===current.guildId&&reference.channelId===current.channelId
        &&!muted(reference.authorId)?reference:current;
    return [...(reference?[reference]:[]),...nearby]
        .filter(l=>l.authorId===current.authorId&&!l.bot&&!l.system&&l.guildId===current.guildId
            &&l.channelId===current.channelId&&before(l,current)&&l.at<=pivot.at&&pivot.at-l.at<=3*60_000
            &&asText(l.text,180).length>=5)
        .sort((a,b)=>b.at-a.at)[0]?.text.trim().slice(0,180)??null;
}

export function selectResidentContext(options:{
    current:ResidentContextLine; reference?:ResidentContextLine; nearby:Iterable<ResidentContextLine>;
    self:string; muted:(author:string)=>boolean;
}){
    const {current,reference,nearby,self,muted}=options;
    const eligible=(line:ResidentContextLine)=>line.guildId===current.guildId&&line.channelId===current.channelId
        &&line.id!==current.id&&before(line,current)&&!line.system&&(!line.bot||line.authorId===self)
        &&!muted(line.authorId);
    const focus=reference&&eligible(reference)&&asText(reference.text,850)?reference:undefined;
    // When the quoted message is muted or unavailable, use only a very recent
    // window around the caller, never around an unavailable private anchor.
    const available=[...nearby];
    const parent=focus?.replyToId?available.find(l=>l.id===focus.replyToId&&eligible(l)&&before(l,focus)&&asText(l.text,625)):undefined;
    const pivot=focus?.at??current.at;
    const picked=[...new Map(available.filter(l=>eligible(l)&&l.id!==focus?.id&&l.id!==parent?.id&&Math.abs(l.at-pivot)<=horizon
        &&asText(l.text,240)).map(l=>[l.id,l])).values()]
        .sort((a,b)=>Math.abs(a.at-pivot)-Math.abs(b.at-pivot)||b.at-a.at)
        .slice(0,5).sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));

    const label=(line:ResidentContextLine)=>line.authorId===self?'Dot':line.authorId===current.authorId?'今回の話し手':'別の参加者';
    const quote=(line:ResidentContextLine,cap:number)=>({speaker:label(line),text:asText(line.text,cap)});
    const ids=new Set([...(focus?[focus.id]:[]),...(parent?[parent.id]:[]),...picked.map(l=>l.id)]);
    return {
        focusId:focus?.id, parentId:parent?.id,
        // IDs live locally for deduplication and never go into the prompt.
        ids, focus:focus?quote(focus,850):undefined,
        parent:parent?quote(parent,625):undefined,
        nearby:picked.map(l=>({id:l.id,related:!!focus&&(l.replyToId===focus.id||!!parent&&l.replyToId===parent.id),...quote(l,240)})),
    };
}
export type SelectedResidentContext=ReturnType<typeof selectResidentContext>;
export function buildResidentReplyContext(options:Parameters<typeof selectResidentContext>[0]):string{
    const ctx=selectResidentContext(options);
    return ctx.ids.size?JSON.stringify({replyTo:ctx.focus,replyParent:ctx.parent,
        nearby:ctx.nearby.map(({id,related,...row})=>row)}):'';
}
export function buildResidentModelHistory(turns:DotLine[],notes:string[],text:string,ctx?:SelectedResidentContext){
    const known=new Set<string>();
    const focus=ctx?.focusId;
    let saved=focus?turns.filter(t=>t.answerId===focus||t.userId===focus||t.userId===ctx?.parentId):turns;
    // Old records have no IDs. Drop strong textual duplicates of the quoted
    // message or direct parent rather than repeating them to the model.
    if(focus){
        saved=saved.filter(t=>{
            const focusInPair=t.answerId===focus||t.userId===focus;
            const bothAlreadyPresent=!!ctx?.parentId&&!!t.userId&&!!t.answerId&&ctx.ids.has(t.userId)&&ctx.ids.has(t.answerId);
            return focusInPair&&!bothAlreadyPresent;
        });
    }
    const conversation:{role:'user'|'assistant';content:string}[]=[];
    const fingerprint=(text:string)=>asText(text.replace(/<@!?\d+>/gu,''),240);
    const historyText=new Set<string>();
    for(const t of saved.slice(-4)){
        if(!t.user.trim()||!t.answer.trim())continue;
        // A quoted reply already occupies the focus slot; retain only the
        // preceding question as quoted context when Discord didn't fetch it.
        if(focus&&t.answerId===focus){
            if(!ctx?.parent)historyText.add(fingerprint(t.user));
            continue;
        }
        if(focus)continue;
        if(t.userId)known.add(t.userId);
        if(t.answerId)known.add(t.answerId);
        historyText.add(fingerprint(t.user));historyText.add(fingerprint(t.answer));
        conversation.push({role:'user',content:t.user},{role:'assistant',content:t.answer});
    }
    const storedParent=focus&&!ctx?.parent?saved.find(t=>t.answerId===focus)?.user:undefined;
    const nearby=ctx?.nearby.filter(q=>(!focus||q.related)&&!known.has(q.id)&&!historyText.has(fingerprint(q.text))).slice(0,focus?4:2)
        .map(({id,related,...row})=>row)??[];
    const quoted={reply_to:ctx?.focus,reply_parent:ctx?.parent??(storedParent?{speaker:'今回の話し手',text:asText(storedParent,625)}:undefined),
        nearby:nearby.length?nearby:undefined,notes:notes.length?notes:undefined};
    const content=quoted.reply_to||quoted.reply_parent||quoted.nearby||quoted.notes
        ?JSON.stringify({...quoted,current_request:text}):text;
    return {conversation,content};
}
