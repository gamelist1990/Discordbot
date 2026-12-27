/**
 * A fixed, total interpreter for small JSON programs. Not JavaScript, a shell,
 * node:vm, a filesystem API, or a network client. It has no host imports.
 */
export type ResidentComputeScope={guildId:string;channelId:string;actorId:string};
type Value=null|boolean|number|string|Value[]|{[key:string]:Value};
type FrozenWorkspace={expiresAt:number;files:Map<string,Value>};
const CAP={source:6000,depth:12,nodes:500,list:128,keys:64,string:4096,steps:24,files:8,workspace:16_384,output:1450,sessions:128};
const TTL=30*60_000;
const id=/^\d{17,20}$/u;
const name=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,26}$/u;
const denied=new Set(['__proto__','prototype','constructor']);
const error=(message:string):never=>{throw Error(message);};
const kb=(v:unknown)=>Buffer.byteLength(JSON.stringify(v),'utf8');
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const filename=(v:unknown):string=>typeof v==='string'&&name.test(v)&&!denied.has(v)?v:error('ファイル名は半角英数字・ハイフン・下線で27文字以内です。');
const str=(v:unknown):string=>typeof v==='string'?v:error('文字列が必要です。');
const num=(v:unknown):number=>typeof v==='number'&&Number.isFinite(v)?v:error('有限の数値が必要です。');
const list=(v:Value):Value[]=>Array.isArray(v)?v:error('配列が必要です。');
const eachNum=(v:Value):number[]=>list(v).map(x=>num(x));
function int(v:Value,limit:number):number{
    const n=num(v);
    return Number.isInteger(n)&&n>=0&&n<=limit?n:error('整数の範囲を超えています。');
}
function inspect(v:unknown,b:{remaining:number},d=0):asserts v is Value{
    if(--b.remaining<0||d>CAP.depth)error('データの構造が大きすぎます。');
    if(v===null||typeof v==='boolean')return;
    if(typeof v==='number'){num(v);return;}
    if(typeof v==='string'){
        if(Buffer.byteLength(v,'utf8')>CAP.string)error('文字列が大きすぎます。');
        return;
    }
    if(Array.isArray(v)){
        if(v.length>CAP.list)error('配列が大きすぎます。');
        for(const x of v)inspect(x,b,d+1);
        return;
    }
    if(record(v)){
        const keys=Object.keys(v);
        if(keys.length>CAP.keys||keys.some(k=>k.length>100||denied.has(k)))error('使えないキー、またはキーが多すぎます。');
        for(const k of keys)inspect(v[k],b,d+1);
        return;
    }
    error('JSON値が必要です。');
}
function safeValue(x:unknown):Value{
    inspect(x,{remaining:CAP.nodes});
    if(kb(x)>CAP.workspace)error('中間データが大きすぎます。');
    return x;
}
function operation(op:string,args:Value[],files:Map<string,Value>):Value{
    const count=(n:number)=>{if(args.length!==n)error('引数の数が合いません。');};
    const numeric=(f:(a:number,b:number)=>number)=>{count(2);return num(f(num(args[0]),num(args[1])));};
    switch(op){
        case 'add':return numeric((a,b)=>a+b);
        case 'sub':return numeric((a,b)=>a-b);
        case 'mul':return numeric((a,b)=>a*b);
        case 'div':return numeric((a,b)=>a/b);
        case 'mod':return numeric((a,b)=>a%b);
        case 'pow':return numeric((a,b)=>a**b);
        case 'min':case 'max':case 'sum':case 'mean':{
            count(1);const numbers=eachNum(args[0]);if(!numbers.length)error('数値の配列が空です。');
            if(op==='min')return Math.min(...numbers);
            if(op==='max')return Math.max(...numbers);
            const total=numbers.reduce((a,b)=>num(a+b),0);
            return op==='mean'?total/numbers.length:total;
        }
        case 'eq':count(2);return JSON.stringify(args[0])===JSON.stringify(args[1]);
        case 'lt':count(2);return num(args[0])<num(args[1]);
        case 'len':{
            count(1);const v=args[0];
            return typeof v==='string'?[...v].length:Array.isArray(v)?v.length:record(v)?Object.keys(v).length:error('文字列・配列・オブジェクトが必要です。');
        }
        case 'split':{
            count(2);const sep=str(args[1]);if(!sep.length)error('空でない区切り文字が必要です。');
            return str(args[0]).split(sep,CAP.list+1);
        }
        case 'join':{
            count(2);const values=list(args[0]).map(str),sep=str(args[1]);
            if(values.reduce((n,v)=>n+Buffer.byteLength(v),0)+Math.max(0,values.length-1)*Buffer.byteLength(sep)>CAP.string)
                error('結合結果が大きすぎます。');
            return values.join(sep);
        }
        case 'sort':{
            count(1);const values=list(args[0]);
            if(values.every(v=>typeof v==='number'))return eachNum(values).sort((a,b)=>a-b);
            return values.map(str).sort();
        }
        case 'get':{
            count(2);const v=args[0],key=args[1];
            if(Array.isArray(v))return v[int(key,CAP.list)]??null;
            const field=str(key);
            if(!record(v)||denied.has(field))error('使えないキーです。');
            return Object.hasOwn(v as object,field)?(v as Record<string,Value>)[field]:null;
        }
        case 'json_parse':{
            count(1);let result:unknown;
            try{result=JSON.parse(str(args[0]));}catch{return error('JSONを読み取れません。');}
            return safeValue(result);
        }
        case 'json_stringify':count(1);return JSON.stringify(args[0]);
        case 'files':count(0);return [...files.keys()].sort();
        default:return error('未対応の演算です。');
    }
}
function evaluate(v:unknown,files:Map<string,Value>,budget:{remaining:number},depth=0):Value{
    if(--budget.remaining<0||depth>CAP.depth)error('プログラムが複雑すぎます。');
    if(record(v)){
        const keys=Object.keys(v);
        if(keys.length===1&&Object.hasOwn(v,'file')){
            const key=filename(v.file);
            if(!files.has(key))error('このセッション内にそのファイルはありません。');
            return files.get(key)!;
        }
        if(keys.length===1&&Object.hasOwn(v,'literal'))return safeValue(v.literal);
        if(Object.hasOwn(v,'op')){
            const args=v.args;
            if(keys.length!==2||!Array.isArray(args)||args.length>8)return error('演算は op と args で指定してください。');
            return safeValue(operation(str(v.op),args.map(x=>evaluate(x,files,budget,depth+1)),files));
        }
    }
    return safeValue(v);
}
function keyOf(scope:ResidentComputeScope):string{
    const {guildId,channelId,actorId}=scope;
    if(![guildId,channelId,actorId].every(x=>typeof x==='string'&&id.test(x)))error('セッションを確認できません。');
    return `${guildId}/${channelId}/${actorId}`;
}
export class ResidentComputeWorkspace{
    private readonly workspaces=new Map<string,FrozenWorkspace>();
    constructor(private readonly now:()=>number=Date.now){}
    clear(scope:ResidentComputeScope){this.workspaces.delete(keyOf(scope));}
    clearActor(guildId:string,actorId:string){
        if(![guildId,actorId].every(x=>typeof x==='string'&&id.test(x)))return;
        for(const k of this.workspaces.keys())if(k.startsWith(guildId+'/')&&k.endsWith('/'+actorId))this.workspaces.delete(k);
    }
    /** Strict synchronous instruction/data bounds prevent unbounded execution. */
    execute(scope:ResidentComputeScope,program:string):string{
        const session=keyOf(scope);
        const now=this.now();
        for(const [k,v] of this.workspaces)if(v.expiresAt<=now)this.workspaces.delete(k);
        if(typeof program!=='string'||Buffer.byteLength(program,'utf8')>CAP.source)error('プログラムは6,000バイト以内にしてください。');
        const source=program.trim().replace(/^```(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n```$/iu,'$1');
        let script:unknown;
        try{script=JSON.parse(source);}catch{return error('JSON形式のプログラムを指定してください。');}
        inspect(script,{remaining:CAP.nodes});
        if(!record(script)||Object.keys(script).some(k=>!['steps','return'].includes(k)))return error('steps と return を指定してください。');
        const steps=script.steps===undefined?[]:script.steps;
        if(!Array.isArray(steps)||steps.length>CAP.steps||(!steps.length&&!Object.hasOwn(script,'return')))return error('steps は24件までです。');
        const files=new Map(this.workspaces.get(session)?.files);
        const budget={remaining:CAP.nodes};
        let result:Value=null;
        for(const step of steps){
            if(!record(step))return error('各ステップには save/value を指定してください。');
            if(Object.keys(step).length===2&&Object.hasOwn(step,'save')&&Object.hasOwn(step,'value')){
                const n=filename(step.save);result=evaluate(step.value,files,budget);files.set(n,result);
                if(files.size>CAP.files||kb([...files])>CAP.workspace)error('このセッションのファイル容量を超えています。');
            }else return error('各ステップには save/value を指定してください。');
        }
        if(Object.hasOwn(script,'return'))result=evaluate(script.return,files,budget);
        const output=JSON.stringify(result);
        if(Buffer.byteLength(output,'utf8')>CAP.output)error('結果が大きすぎます。get / len で一部だけ確認してください。');
        if(files.size){
            if(!this.workspaces.has(session)&&this.workspaces.size>=CAP.sessions){
                // No silent eviction of a different actor's workspace.
                return error('現在ワークスペースの上限に達しています。時間を置いてください。');
            }
            this.workspaces.set(session,{files,expiresAt:now+TTL});
        }
        return output;
    }
}
