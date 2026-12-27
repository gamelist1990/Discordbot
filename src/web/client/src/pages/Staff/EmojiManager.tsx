import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import s from './EmojiManager.module.css';

type Emoji = {id:string; name:string; url:string; animated:boolean; managed:boolean; available:boolean; label:string; usage:string};
type Upload = {id:string;dataUrl:string;fileName:string;name:string;label:string;usage:string;target:string};
type Operation = {kind:'create'|'update'|'replace'|'delete';id?:string;imageId?:string;name?:string;label?:string;usage?:string};
type Preview = {id:string;operations:(Operation & {target?:{id:string;name:string}})[]};
type Result = {ok:boolean;kind:Operation['kind'];name:string;error?:string};
type Guild = {id:string;name:string};
const captions={create:'新規登録',update:'名前・意味の変更',replace:'画像を置換',delete:'削除'};
const defaultName=(file:string)=>{const name=file.replace(/\.[^.]+$/,'').normalize('NFKC').replace(/[^a-z0-9_]+/gi,'_').replace(/^_+|_+$/g,'').slice(0,32);return name.length>=2?name:'';};
async function call<T>(url:string,init?:RequestInit):Promise<T>{
  const res=await fetch(url,{credentials:'include',cache:'no-store',...init});
  const body=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(body.error??`HTTP ${res.status}`);
  return body;
}
const json=(body:unknown)=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const err=(e:unknown)=>e instanceof Error?e.message:'操作に失敗しました。';
export default function EmojiManagerPage() {
  const [guilds,setGuilds]=useState<Guild[]>([]), [guild,setGuild]=useState('');
  const [rows,setRows]=useState<Emoji[]>([]), [canManage,setCanManage]=useState(false);
  const [query,setQuery]=useState(''), [editing,setEditing]=useState<Emoji|null>(null);
  const [uploads,setUploads]=useState<Upload[]>([]), [preview,setPreview]=useState<Preview|null>(null);
  const [busy,setBusy]=useState(false), [aiBusy,setAiBusy]=useState(false), [aiProgress,setAiProgress]=useState(''), [error,setError]=useState(''),[results,setResults]=useState<Result[]>([]);
  const active=useRef(''),cancelBulk=useRef(false),fileSelect=useRef<HTMLInputElement>(null),confirmButton=useRef<HTMLButtonElement>(null);
  const base=(id=guild)=>`/api/staff/emoji-manager/${encodeURIComponent(id)}`;
  async function refresh(id:string){
    try{
      const data=await call<{items:Emoji[];canManage:boolean}>(base(id));
      if(active.current===id){setRows(data.items);setCanManage(data.canManage);}
    }catch(e){if(active.current===id)setError(err(e));}
  }
  useEffect(()=>{let current=true;void call<{guilds:Guild[]}>('/api/staff/guilds').then(({guilds})=>{
    if(current){setGuilds(guilds);setGuild(guilds[0]?.id??'');}
  }).catch(e=>{if(current)setError(err(e));}); return()=>{current=false;};},[]);
  useEffect(()=>{
    active.current=guild;setRows([]);setCanManage(false);setEditing(null);setUploads([]);setPreview(null);setResults([]);setError('');
    if(guild)void refresh(guild);
  },[guild]);
  useEffect(()=>{if(preview)confirmButton.current?.focus();},[preview]);
  const visible=rows.filter(row=>[row.name,row.label,row.usage].some(x=>x.toLowerCase().includes(query.toLowerCase().trim())));
  async function withBusy(work:()=>Promise<void>){
    if(busy)return;setBusy(true);setError('');
    try{await work();}catch(e){setError(err(e));}finally{setBusy(false);}
  }
  async function addFiles(files:FileList|null){
    if(!files?.length||!canManage)return;
    const remaining=12-uploads.length;
    if(remaining<=0){setError('1回につき12件までです。');return;}
    await withBusy(async()=>{
      const failures:string[]=[];
      for(const f of [...files].slice(0,remaining)){
        if(f.size>6*1024*1024){failures.push(f.name+'：6 MBを超えています');continue;}
        try{
          const data=await call<{id:string;dataUrl:string}>(base()+'/upload',{
            method:'POST',headers:{'Content-Type':'application/octet-stream'},body:f,
          });
          setUploads(before=>[...before,{...data,fileName:f.name,name:defaultName(f.name),label:'',usage:'',target:''}]);
        }catch(e){failures.push(f.name+'：'+err(e));}
      }
      if(files.length>remaining) failures.unshift(`先頭${remaining}件だけ追加しました（上限12件）。`);
      if(failures.length)setError(failures.join('\n'));
    });
  }
  function patchUpload(id:string,delta:Partial<Upload>){setUploads(before=>before.map(row=>row.id===id?{...row,...delta}:row));setPreview(null);}
  async function validate(operations:Operation[]){
    await withBusy(async()=>{setPreview(await call<Preview>(base()+'/preview',json({operations})));setResults([]);});
  }
  async function apply(){
    if(!preview)return;
    await withBusy(async()=>{
      const submitted=preview;setPreview(null);
      const r=await call<{results:Result[]}>(base()+'/apply',json({id:submitted.id}));
      setResults(r.results);setEditing(null);
      const used=new Set(submitted.operations.map(x=>x.imageId));setUploads(before=>before.filter(x=>!used.has(x.id)));
      await refresh(guild);
    });
  }
  async function suggestForExisting(target:Emoji){
    if(busy||aiBusy||!canManage)return;
    setEditing(target);setAiBusy(true);setError('');
    try{
      const data=await call<{name:string;label:string;usage:string}>(base()+'/suggest',json({id:target.id}));
      setEditing(cur=>cur&&cur.id===target.id?{...cur,name:data.name||cur.name,label:data.label||cur.label,usage:data.usage||cur.usage}:cur);
    }catch(e){setError(err(e));}finally{setAiBusy(false);}
  }
  async function suggestForUpload(uploadId:string){
    if(busy||aiBusy||!canManage)return;
    setAiBusy(true);setError('');
    try{
      const data=await call<{name:string;label:string;usage:string}>(base()+'/suggest',json({imageId:uploadId}));
      patchUpload(uploadId,{name:data.name,label:data.label,usage:data.usage});
    }catch(e){setError(err(e));}finally{setAiBusy(false);}
  }
  const jobStorageKey=(gid:string)=>`emoji_ai_job_${gid}`;
  async function pollSuggestJob(gid:string,jobId:string,mode:'existing'|'upload',targetIds:string[]){
    setAiBusy(true);setError('');
    try{
      while(active.current===gid){
        let job:{status:'running'|'done'|'error';total:number;elapsedMs?:number;items?:{key:string;name:string;label:string;usage:string}[];error?:string};
        try{
          job=await call(base(gid)+'/suggest-jobs/'+encodeURIComponent(jobId));
        }catch(e){
          if(document.hidden){await new Promise(r=>setTimeout(r,2000));continue;}
          throw e;
        }
        if(job.status==='running'){
          const sec=Math.floor((job.elapsedMs??0)/1000);
          setAiProgress(`${job.total}件の画像を裏でAI解析中…（${sec}秒経過・タブを切り替えても継続します）`);
          await new Promise(r=>setTimeout(r,2000));
          continue;
        }
        sessionStorage.removeItem(jobStorageKey(gid));
        if(job.status==='error')throw new Error(job.error??'AI命名に失敗しました。');
        const items=job.items??[];
        const map=new Map(items.map(x=>[x.key,x]));
        if(mode==='upload'){
          setUploads(before=>before.map(u=>{const hit=map.get(u.id);return hit?{...u,name:hit.name,label:hit.label,usage:hit.usage}:u;}));
          setPreview(null);
          return;
        }
        const liveData=await call<{items:Emoji[];canManage:boolean}>(base(gid));
        if(active.current!==gid)return;
        setRows(liveData.items);setCanManage(liveData.canManage);
        const targetSet=new Set(targetIds);
        const usedNames=new Set(liveData.items.filter(r=>!targetSet.has(r.id)).map(r=>r.name.toLowerCase()));
        const uniqueName=(baseName:string)=>{
          let cand=baseName.slice(0,32);let n=2;
          while(usedNames.has(cand.toLowerCase())){const suf=`_${n++}`;cand=baseName.slice(0,32-suf.length)+suf;}
          usedNames.add(cand.toLowerCase());return cand;
        };
        const ops:Operation[]=[];
        for(const id of targetIds){
          const row=liveData.items.find(r=>r.id===id);
          const hit=map.get(id);
          if(!row||!hit)continue;
          ops.push({kind:'update',id:row.id,name:uniqueName(hit.name||row.name),label:hit.label||row.label,usage:hit.usage||row.usage});
        }
        if(ops.length>0){
          setAiProgress(`変更プレビューを作成中… (${ops.length}件)`);
          setPreview(await call<Preview>(base(gid)+'/preview',json({operations:ops})));
        }
        return;
      }
    }catch(e){
      sessionStorage.removeItem(jobStorageKey(gid));
      setError(err(e));
    }finally{setAiBusy(false);setAiProgress('');}
  }
  useEffect(()=>{
    if(!guild||aiBusy)return;
    const saved=sessionStorage.getItem(jobStorageKey(guild));
    if(!saved)return;
    try{
      const parsed=JSON.parse(saved) as {jobId:string;mode:'existing'|'upload';targetIds:string[]};
      if(parsed?.jobId)void pollSuggestJob(guild,parsed.jobId,parsed.mode,parsed.targetIds??[]);
    }catch{sessionStorage.removeItem(jobStorageKey(guild));}
  },[guild]);
  async function suggestAllUploads(){
    if(busy||aiBusy||!canManage||uploads.length===0)return;
    setAiBusy(true);setError('');setAiProgress(`アップロード画像 ${uploads.length}件のAIジョブを開始中…`);
    try{
      const targetIds=uploads.map(u=>u.id);
      const started=await call<{jobId:string}>(base()+'/suggest-batch',json({items:targetIds.map(imageId=>({imageId}))}));
      sessionStorage.setItem(jobStorageKey(guild),JSON.stringify({jobId:started.jobId,mode:'upload',targetIds}));
      await pollSuggestJob(guild,started.jobId,'upload',targetIds);
    }catch(e){setError(err(e));setAiBusy(false);setAiProgress('');}
  }
  async function bulkSuggestExisting(onlyUnset:boolean){
    if(busy||aiBusy||!canManage)return;
    const pool=visible.filter(r=>!r.managed&&(!onlyUnset||(!r.label&&!r.usage)));
    const targets=pool.slice(0,12);
    if(targets.length===0){setError(onlyUnset?'AI用の名前・使いどころが未設定の絵文字はありません。':'対象の絵文字がありません。');return;}
    setAiBusy(true);setError('');setResults([]);setEditing(null);
    setAiProgress(`${targets.length}件のAI一括命名ジョブを開始中…`);
    try{
      const targetIds=targets.map(r=>r.id);
      const started=await call<{jobId:string}>(base()+'/suggest-batch',json({items:targetIds.map(id=>({id}))}));
      sessionStorage.setItem(jobStorageKey(guild),JSON.stringify({jobId:started.jobId,mode:'existing',targetIds}));
      await pollSuggestJob(guild,started.jobId,'existing',targetIds);
    }catch(e){setError(err(e));setAiBusy(false);setAiProgress('');}
  }
  return <main className={s.page}>
    <header className={s.header}>
      <Link to="/staff">← スタッフツール</Link><p className={s.eyebrow}>SERVER TOOLS</p>
      <h1>絵文字管理</h1>
      <p>サーバーのカスタム絵文字と、Staff AIに伝える名前・使いどころを管理します。</p>
    </header>
    <section className={s.controls}>
      <label>サーバー<select value={guild} disabled={busy||!!preview} onChange={e=>setGuild(e.target.value)}>
        {guilds.length===0&&<option value="">サーバーを取得中…</option>}
        {guilds.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>
      <label>絵文字を検索<input placeholder="名前・意味で検索" value={query} onChange={e=>setQuery(e.target.value)} /></label>
      <button disabled={busy||!guild} onClick={()=>void refresh(guild)}>一覧を更新</button>
    </section>
    {error&&<p role="alert" className={s.error}>{error}</p>}
    {guild&&!canManage&&<p className={s.note}>閲覧のみ。変更には、スタッフとBotにDiscordの「サーバーの表現を管理」権限が必要です。</p>}
    {canManage&&<section className={s.panel}>
      <div className={s.sectionHead}><div><h2>画像を一括アップロード</h2>
        <p>一度に12枚。PNG・JPEG・GIF・WebP、各6 MB以下。最大128 px・256 KiBに収まるよう変換します。</p></div>
        <button className={s.primary} disabled={busy||!!preview||uploads.length>=12} onClick={()=>fileSelect.current?.click()}>画像を選ぶ</button>
        <input ref={fileSelect} type="file" multiple accept=".png,.jpg,.jpeg,.gif,.webp" hidden onChange={async e=>{
          const input=e.currentTarget;await addFiles(input.files);input.value='';
        }} />
      </div>
      {uploads.map(u=><div className={s.upload} key={u.id}>
        <img src={u.dataUrl} alt={u.fileName} /><div className={s.fields}>
          <small>{u.fileName}</small>
          <label>処理<select disabled={busy||!!preview} value={u.target} onChange={e=>{
            const target=rows.find(x=>x.id===e.target.value);
            patchUpload(u.id,target?{target:target.id,name:target.name,label:target.label,usage:target.usage}:{target:'',name:defaultName(u.fileName)});
          }}><option value="">新規登録</option>
            {rows.filter(r=>!r.managed).map(r=><option value={r.id} key={r.id}>置換：{r.name} · {r.id.slice(-5)}</option>)}</select></label>
          <label>Discord名<input value={u.name} maxLength={32} disabled={busy||!!preview} onChange={e=>patchUpload(u.id,{name:e.target.value})}/></label>
          <label>AI用の名前<input value={u.label} maxLength={48} disabled={busy||!!preview} onChange={e=>patchUpload(u.id,{label:e.target.value})}/></label>
          <label>表現・使いどころ<input value={u.usage} maxLength={180} disabled={busy||!!preview} onChange={e=>patchUpload(u.id,{usage:e.target.value})}/></label>
        </div><div className={s.actions}><button disabled={busy||aiBusy||!!preview} onClick={()=>void suggestForUpload(u.id)}>{aiBusy?'提案中…':'AI命名'}</button><button disabled={busy||!!preview} onClick={()=>setUploads(before=>before.filter(row=>row.id!==u.id))}>取り除く</button></div>
      </div>)}
      {uploads.length>0&&<div className={s.actions}>
        <button disabled={busy||aiBusy||!!preview} onClick={()=>void suggestAllUploads()}>すべてAI命名（{uploads.length}件）</button>
        <button disabled={busy||aiBusy||!!preview} className={s.primary} onClick={()=>void validate(uploads.map(u=>({
          kind:u.target?'replace':'create',id:u.target||undefined,imageId:u.id,name:u.name,label:u.label,usage:u.usage,
        })))}>変更内容を確認（{uploads.length}件）</button>
      </div>}
    </section>}
    <section className={s.panel}>
      <div className={s.sectionHead}>
        <div><h2>登録済みの絵文字</h2><p>{visible.length} / {rows.length}件（未設定 {visible.filter(r=>!r.managed&&!r.label&&!r.usage).length}件）</p></div>
        {canManage&&<div className={s.actions}>
          {visible.some(r=>!r.managed&&!r.label&&!r.usage)
            ?<button className={s.primary} disabled={busy||aiBusy||!!preview} onClick={()=>void bulkSuggestExisting(true)}>未設定を一括AI命名（最大12件）</button>
            :<button disabled={busy||aiBusy||!!preview||visible.length===0} onClick={()=>void bulkSuggestExisting(false)}>表示中を一括AI命名（最大12件）</button>}
        </div>}
      </div>
      {aiProgress&&<div className={s.note} role="status">{aiProgress}</div>}
      {editing&&<div className={s.editor}>
        <img src={editing.url} alt="" />
        <label>Discord名<input disabled={busy||!!preview} value={editing.name} maxLength={32} onChange={e=>setEditing({...editing,name:e.target.value})}/></label>
        <label>AI用の名前<input disabled={busy||!!preview} value={editing.label} maxLength={48} onChange={e=>setEditing({...editing,label:e.target.value})}/></label>
        <label>表現・使いどころ<input disabled={busy||!!preview} value={editing.usage} maxLength={180} placeholder="例：成功を祝う、よくできた" onChange={e=>setEditing({...editing,usage:e.target.value})}/></label>
        <button disabled={busy||aiBusy||!!preview} onClick={()=>void suggestForExisting(editing)}>{aiBusy?'AIが画像を見ています…':'AIで名前・IDを提案'}</button>
        <button className={s.primary} disabled={busy||aiBusy||!!preview} onClick={()=>void validate([{kind:'update',...editing}])}>変更を確認</button>
        <button disabled={busy||aiBusy||!!preview} onClick={()=>setEditing(null)}>閉じる</button>
      </div>}
      <div className={s.grid}>{visible.map(row=><article className={s.emoji} key={row.id}>
        <img src={row.url} loading="lazy" alt={row.name}/>
        <div className={s.emojiInfo}><strong>:{row.name}:</strong>
          <span>{row.animated?'GIF':'静止画'}{row.managed?' · Discord管理':''}{!row.available?' · 利用不可':''}</span>
          {row.label&&<b>{row.label}</b>}{row.usage&&<p>{row.usage}</p>}
        </div>
        {canManage&&!row.managed&&<div className={s.actions}><button disabled={busy||aiBusy||!!preview} onClick={()=>void suggestForExisting(row)}>AI命名</button><button disabled={busy||aiBusy||!!preview} onClick={()=>setEditing(row)}>編集</button>
          <button disabled={busy||aiBusy||!!preview} className={s.danger} onClick={()=>void validate([{kind:'delete',id:row.id}])}>削除</button></div>}
      </article>)}</div>
    </section>
    {preview&&<div className={s.backdrop}><section className={s.confirm} role="dialog" aria-modal="true" aria-label="変更内容の確認" onKeyDown={e=>{
      if(e.key==='Escape'&&!busy){e.preventDefault();setPreview(null);}
      if(e.key==='Tab'){
        const buttons=[...e.currentTarget.querySelectorAll('button:not(:disabled)')];
        const first=buttons.at(0),last=buttons.at(-1);
        if(e.shiftKey&&document.activeElement===first){e.preventDefault();(last as HTMLElement|undefined)?.focus();}
        if(!e.shiftKey&&document.activeElement===last){e.preventDefault();(first as HTMLElement|undefined)?.focus();}
      }
    }}>
      <h2>変更内容の確認</h2>
      {preview.operations.some(x=>x.kind==='replace'||x.kind==='delete')&&<p className={s.note}>削除は元に戻せません。画像の置換は空き枠を1つ使い、新しい絵文字IDを作ります。過去の投稿にある旧IDは置き換わりません。</p>}
      <ul className={s.previewRows}>{preview.operations.map((op,i)=>{
        const before=rows.find(x=>x.id===op.target?.id),after=uploads.find(x=>x.id===op.imageId);
        return <li key={i}>
          <div className={s.previewImages}>
            {before&&<img src={before.url} alt="現在の画像" />}
            {before&&after&&<span aria-hidden="true">→</span>}
            {after&&<img src={after.dataUrl} alt="新しい画像" />}
          </div>
          <div><strong>{captions[op.kind]}</strong> {op.target?.name??''}{op.target&&op.name?' → ':''}{op.name??''}
            {op.target?.id&&<small> · ID末尾 {op.target.id.slice(-5)}</small>}
            {op.label&&<small> · {op.label}</small>}{op.usage&&<small> · {op.usage}</small>}</div>
        </li>;
      })}</ul>
      <div className={s.actions}><button ref={confirmButton} disabled={busy} onClick={()=>setPreview(null)}>キャンセル</button>
        <button className={s.primary} disabled={busy} onClick={()=>void apply()}>この内容で実行</button></div>
    </section></div>}
    {results.length>0&&<section className={s.panel} aria-live="polite"><h2>結果</h2><ul>
      {results.map((r,i)=><li key={i}>{r.ok?'成功':'失敗'} · {captions[r.kind]} · {r.name}{r.error?'：'+r.error:''}</li>)}
    </ul></section>}
  </main>;
}
