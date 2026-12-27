import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, copyFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DotEvent } from './DotResidentCore.js';

type Identity=Pick<DotEvent,'guildId'|'channelId'|'actorId'>;
type GuestLanguage='bash'|'python3';
type VMResult={ok:true;exitCode:number;output:string}|{ok:false;timedOut?:boolean;error:string};
type Lease={directory:string;expires:number;child?:ChildProcessWithoutNullStreams;clear?:boolean};
const ID=/^\d{17,20}$/u;
const TTL=30*60_000;
const MAX_SESSIONS=12;
const MAX_REPLY_BYTES=16_384;
const session=(e:Identity)=>[e.guildId,e.channelId,e.actorId].every(s=>ID.test(s))
    ?[e.guildId,e.channelId,e.actorId].join('/') : null;
const failure=(error:string):Extract<VMResult,{ok:false}>=>({ok:false,error});
const readyFile=(info:Stats,expectedUid:number)=>info.isFile()&&info.uid===expectedUid&&(info.mode&0o022)===0;

export class ResidentLinuxVM {
    private readonly sessions=new Map<string,Lease>();
    private readonly runtime=join(homedir(),'.local','share','pex-resident-linuxvm','current');
    private readonly state=join(homedir(),'.cache','pex-resident-linuxvm');
    private janitor?:ReturnType<typeof setInterval>;
    private busy=false;
    constructor(){
        this.janitor=setInterval(()=>void this.sweep().catch(()=>undefined),60_000);
        this.janitor.unref();
    }

    private async sweep(){
        const now=Date.now();
        for(const [key,lease] of this.sessions)if(!lease.child&&lease.expires<=now){
            this.sessions.delete(key); await rm(lease.directory,{recursive:true,force:true});
        }
        // Stale directories from a terminated process. Current tracked leases
        // are handled by the in-memory clock, never by matching external paths.
        const uid=process.getuid?.()??-1;
        const active=new Set([...this.sessions.values()].map(x=>x.directory));
        for(const d of await readdir(this.state,{withFileTypes:true}).catch(()=>[])){
            if(!d.isDirectory()||!/^session-[A-Za-z0-9]{6}$/u.test(d.name))continue;
            const path=join(this.state,d.name);
            if(active.has(path))continue;
            const entry=await lstat(path).catch(()=>null);
            if(entry?.isDirectory()&&entry.uid===uid&&(entry.mode&0o077)===0&&entry.mtimeMs<now-TTL-60_000)
                await rm(path,{recursive:true,force:true});
        }
    }

    clear(e:Identity){
        const key=session(e);if(key)this.delete(key);
    }
    clearActor(guildId:string,actorId:string){
        if(!ID.test(guildId)||!ID.test(actorId))return;
        for(const key of this.sessions.keys())if(key.startsWith(guildId+'/')&&key.endsWith('/'+actorId))this.delete(key);
    }
    private delete(key:string){
        const old=this.sessions.get(key);
        if(!old)return;
        old.clear=true;
        if(old.child)this.kill(old.child);
        else {this.sessions.delete(key);void rm(old.directory,{recursive:true,force:true}).catch(()=>undefined);}
    }
    private kill(child:ChildProcessWithoutNullStreams){
        if(!child.pid)return;
        try{process.kill(-child.pid,'SIGKILL');}catch{try{child.kill('SIGKILL');}catch{}}
    }

    async execute(e:Identity,language:GuestLanguage,script:string,signal?:AbortSignal):Promise<VMResult>{
        const key=session(e);
        if(!key||!['bash','python3'].includes(language)||!script.trim()||Buffer.byteLength(script,'utf8')>6000||script.includes('\u0000'))
            return failure('BashまたはPythonのコードを6,000バイト以内で指定してね。');
        if(this.busy)return failure('いま別の実行が動いてる。終わってからもう一度呼んでね。');
        if(signal?.aborted)return failure('実行は取り消されたよ。');
        this.busy=true;
        let lease:Lease|undefined;
        try{
            const uid=process.getuid?.()??-1;
            const root=await lstat(this.runtime);
            if(!root.isDirectory()||root.uid!==uid||(root.mode&0o077)!==0)return failure('隔離VMの環境を確認できなかった。');
            const runner=join(this.runtime,'vm-run.sh');
            if(!readyFile(await lstat(runner),uid)||!readyFile(await lstat(join(this.runtime,'empty.img')),uid))
                return failure('隔離VMの環境を確認できなかった。');
            await mkdir(this.state,{recursive:true,mode:0o700});
            const state=await lstat(this.state);
            if(!state.isDirectory()||state.uid!==uid||(state.mode&0o077)!==0)return failure('作業用フォルダーを確認できなかった。');
            await this.sweep();
            lease=this.sessions.get(key);
            if(!lease){
                if(this.sessions.size>=MAX_SESSIONS)return failure('セッション数が上限に達してる。時間を空けて試してね。');
                const directory=await mkdtemp(join(this.state,'session-'));
                lease={directory,expires:Date.now()+TTL};
                this.sessions.set(key,lease);
                try{await copyFile(join(this.runtime,'empty.img'),join(directory,'disk.img'),constants.COPYFILE_EXCL);}
                catch(e){this.delete(key);throw e;}
            }
            if(signal?.aborted||lease.clear)return failure('実行は取り消されたよ。');
            const child=spawn('/bin/bash',[runner,this.runtime,join(lease.directory,'disk.img'),language],{
                cwd:lease.directory,env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},
                stdio:'pipe',detached:true,
            });
            lease.child=child;
            const discard=()=>this.kill(child);
            signal?.addEventListener('abort',discard,{once:true});
            if(signal?.aborted)discard();
            const timer=setTimeout(discard,35_000);
            try{
                const chunks:Buffer[]=[];
                let count=0;
                const result=await new Promise<number|null>((resolve)=>{
                    child.stdin.on('error',()=>undefined);
                    child.stdout.on('data',(b:Buffer)=>{count+=b.length;if(count>MAX_REPLY_BYTES){discard();return;}chunks.push(b);});
                    child.stderr.resume(); // Never expose host diagnostics through Discord.
                    child.once('error',()=>resolve(null));
                    child.once('close',(code)=>resolve(code));
                    child.stdin.end(script);
                });
                if(result!==0||count>MAX_REPLY_BYTES)return failure('隔離VMの実行が制限時間内に完了しなかった。');
                const output=JSON.parse(Buffer.concat(chunks).toString('utf8')) as VMResult;
                if(output.ok&&typeof output.output==='string'&&Number.isInteger(output.exitCode)){
                    return {...output,output:output.output.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,'').slice(0,2400)};
                }
                if(output.ok===false)return {...failure('隔離VMで実行できなかった。'),timedOut:output.timedOut===true};
                return failure('隔離VMの結果を確認できなかった。');
            }finally{clearTimeout(timer);signal?.removeEventListener('abort',discard);}
        }catch{
            return failure('隔離VMを使えなかった。ホスト上での実行には切り替えないよ。');
        }finally{
            if(lease){
                delete lease.child;
                if(lease.clear){
                    this.sessions.delete(key);await rm(lease.directory,{recursive:true,force:true}).catch(()=>undefined);
                }else lease.expires=Date.now()+TTL;
            }
            this.busy=false;
        }
    }
}

export function formatResidentLinuxResult(result:VMResult):string{
    if(!result.ok)return result.timedOut?'VMの実行時間の上限に達したよ。':result.error;
    const text=result.output.trim().replace(/```/gu,'``\u200b`').slice(0,1400);
    return (result.exitCode?('終了コード '+result.exitCode+'\n'):'')+(text?'```text\n'+text+'\n```':'実行できたよ（出力なし）。');
}
