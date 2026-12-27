import { expect, test, mock } from 'bun:test';
import express from 'express';
import sharp from 'sharp';
import { PermissionFlagsBits } from 'discord.js';
import { createEmojiManagerRoutes, prepareEmojiImage } from '../src/web/routes/staff/emojis.js';
import { database } from '../src/core/persistence/Database.js';
import { selectStaffEmojis } from '../src/commands/staff/subcommands/StaffAIEmojiContext.js';

const g='890315487962095637', other='890315487962095638', oldId='900000000000000001';
const oldRole='900000000000000002', newId='900000000000000003';
const testImage=()=>sharp({create:{width:260,height:260,channels:4,background:'red'}}).png().toBuffer();
test('validates image bytes and produces bounded transparent-capable PNG',async()=>{
 const normalized=await prepareEmojiImage(await testImage());
 const meta=await sharp(normalized.bytes).metadata();
 expect(meta.width).toBe(128);
 expect(meta.hasAlpha).toBe(true);
 expect(normalized.bytes.length).toBeLessThan(256*1024);
 expect(prepareEmojiImage(Buffer.from('<svg>bad</svg>'))).rejects.toThrow('画像');
 const gif=Buffer.from('47494638396101000100800000ffffff00000021ff0b4e45545343415045322e30030100000021f904040a0000002c000000000100010000020244010021f904040a0000002c00000000010001000002024c01003b','hex');
 const animated=await prepareEmojiImage(gif);
 expect(animated.type).toBe('image/gif');
 expect((await sharp(animated.bytes,{animated:true}).metadata()).pages).toBe(2);
});
test('AI usage can find a role-visible emoji by Japanese label',()=>{
 const item={id:oldId,name:'congrats',animated:true,available:true,roles:{cache:new Map()},url:'https://cdn.discordapp.com/emojis/'+oldId+'.gif'};
 const guild={emojis:{cache:new Map([[oldId,item]])}};
 const info=selectStaffEmojis(guild as any,'快挙をお祝いで',[],{[oldId]:{label:'お祝い',usage:'達成を祝う'}});
 expect(info.catalog).toContain('達成を祝う');
 expect(info.catalog).toContain('<a:congrats:'+oldId+'>');
});
test('HTTP permissions, staged preview and one-use scoped tokens; replacement failure safe and successful verified',async()=>{
 let actorNative=true,capacityFailure=false;
 const changes:string[]=[];
 const makeEmoji=(id:string,name:string,roles:string[])=>({
    id,name,roles:{cache:new Map(roles.map(r=>[r,{}]))},imageURL:()=>'/fake.gif',
    edit:mock(async({name:n})=>{items.get(id)!.name=n;changes.push('edit '+id);return items.get(id);}),
    delete:mock(async()=>{items.delete(id);changes.push('delete '+id);}),
 });
 const items=new Map([[oldId,makeEmoji(oldId,'congrats',[oldRole])]]);
 const member=(id:string)=>({
   id,roles:{cache:{has:()=>false}},permissions:{has:(flag:bigint)=>flag===PermissionFlagsBits.Administrator ||
       (flag===PermissionFlagsBits.ManageGuildExpressions&&actorNative)},
 });
 const actual={
   id:g,ownerId:'owner',members:{fetch:async(u:any)=>member(typeof u==='string'?u:u.user),
       fetchMe:async()=>({permissions:{has:()=>true}})},
   emojis:{
     fetch:async(id?:string)=>id?items.get(id):items,
     create:async ({name,roles}:any)=>{
       if(capacityFailure)throw Object.assign(new Error(),{code:30008});
       expect(roles).toEqual([oldRole]);
       const e=makeEmoji(newId,name,[oldRole]);items.set(newId,e);changes.push('create '+newId);return e;
     },
   },
 };
 const bot={client:{guilds:{cache:new Map([[g,actual],[other,{...actual,id:other}]])}}};
 const session= (userId:string)=>({userId,expiresAt:Date.now()+100000,guildIds:[],permissions:[]});
 const sessions=new Map([['valid',session('owner')],['otherUser',session('otherOwner')]]);
 let stored:any={};
 const oldGet=database.get,oldSet=database.set;
 database.get=(async(_g:string,key:string)=>key==='emoji-ai-metadata'?stored:null) as any;
 database.set=(async(_g:string,key:string,value:any)=>{if(key==='emoji-ai-metadata')stored={...value};}) as any;
 const app=express(); app.use(express.json());
 app.use((req:any,_res,next)=>{req.cookies={sessionId:req.get('x-test-session')};next();});
 app.use(createEmojiManagerRoutes(sessions as any,bot as any));
 const server=app.listen(0,'127.0.0.1');
 await new Promise<void>(resolve=>server.on('listening',resolve));
 const address=server.address() as {port:number};
 async function request(id:string,suffix:string,body?:any,key='valid'){
    const binary=Buffer.isBuffer(body);
    const response=await fetch('http://127.0.0.1:'+address.port+'/'+id+suffix,{
        method:body===undefined?'GET':'POST',
        headers:{'x-test-session':key,...(body!==undefined?{'Content-Type':binary?'application/octet-stream':'application/json'}:{})},
        ...(body!==undefined?{body:binary?body:JSON.stringify(body)}:{}),
    });
    return {status:response.status,data:await response.json() as any};
 }
 try{
   expect((await request(g,'',undefined,'x')).status).toBe(401);
   actorNative=false;
   expect((await request(g,'')).data.canManage).toBe(false);
   expect((await request(g,'/preview',{operations:[{kind:'delete',id:oldId}]})).status).toBe(403);
   actorNative=true;
   const start=await request(g,'/upload',await testImage());expect(start.status).toBe(200);
   const operation={kind:'replace',id:oldId,name:'celebrate',imageId:start.data.id,label:'お祝い',usage:'成功を祝う'};
   expect((await request(other,'/preview',{operations:[operation]})).status).toBe(400);
   expect((await request(g,'/preview',{operations:[operation]},'otherUser')).status).toBe(400);
   let preview=await request(g,'/preview',{operations:[operation]});
   expect(preview.status).toBe(200);expect(changes).toEqual([]);
   expect((await request(g,'/apply',{id:preview.data.id},'otherUser')).status).toBe(409);
   capacityFailure=true;
   expect((await request(g,'/apply',{id:preview.data.id})).data.results[0].ok).toBe(false);
   expect(items.has(oldId)).toBe(true);expect(changes).toEqual([]);
   expect((await request(g,'/apply',{id:preview.data.id})).status).toBe(409);
   const staged=await request(g,'/upload',await testImage());
   preview=await request(g,'/preview',{operations:[{...operation,imageId:staged.data.id}]});
   capacityFailure=false;
   expect((await request(g,'/apply',{id:preview.data.id})).data.results[0].ok).toBe(true);
   expect(changes).toEqual(['create '+newId,'delete '+oldId]);
   expect(stored[newId]).toEqual({label:'お祝い',usage:'成功を祝う'});
   preview=await request(g,'/preview',{operations:[{kind:'delete',id:newId}]});
   expect(items.has(newId)).toBe(true);
   expect((await request(g,'/apply',{id:preview.data.id})).data.results[0].ok).toBe(true);
   expect(items.has(newId)).toBe(false);
 } finally {database.get=oldGet;database.set=oldSet;server.close();}
});
