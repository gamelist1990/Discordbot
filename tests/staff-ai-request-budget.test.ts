import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ChatGPTClient, ModelRequestBudget, AIRequestBudgetError } from '../src/core/ai/ChatGPTClient.ts';
import { StaffAILiveUpdates } from '../src/commands/staff/subcommands/StaffAILiveUpdates.ts';
import { StaffAIStreamState } from '../src/commands/staff/subcommands/StaffAIStreamState.ts';

test('shared Staff budget stops a second request, and buffered answer reports drafting', async()=>{
    let posts=0;
    const s=http.createServer((req,res)=>{
        req.resume();
        if(req.method!=='POST'){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[{"id":"test-model"}]}');return;}
        posts++;
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.write('data: '+JSON.stringify({type:'response.output_text.delta',item_id:'one',delta:'verified answer'})+'\n\n');
        res.end('data: '+JSON.stringify({type:'response.completed',response:{id:'r',output:[]}})+'\n\n');
    });
    await new Promise<void>(r=>s.listen(0,'127.0.0.1',()=>r()));
    try {
        const endpoint='http://127.0.0.1:'+(s.address() as any).port+'/v1';
        const client=new ChatGPTClient({apiEndpoint:endpoint,apiKey:'test',defaultModel:'test-model'});
        const b=new ModelRequestBudget(1);
        const state=new StaffAIStreamState(false,true);
        state.notePrefillStart(123);
        const opts={model:'test-model',strictModel:true,requestBudget:b,suppressToolTurnText:true,
            onBufferedAnswer:()=>state.noteBufferedAnswer(),maxRateLimitRounds:0};
        let out='';
        await client.streamResponse([{role:'user',content:'test'}],d=>{if(d.type==='text')out+=d.text},opts);
        assert.equal(out,'verified answer');
        assert.match(state.renderDiscord(false).embeds[0].title??'',/回答を生成中/);
        await assert.rejects(client.streamResponse([{role:'user',content:'test'}],()=>{},opts),AIRequestBudgetError);
        assert.equal(posts,1);
        assert.equal(b.used,1);
    } finally {
        s.closeAllConnections();
        await new Promise<void>(r=>s.close(()=>r()));
    }
});
test('final response never waits behind queued stale milestone edits', async()=>{
    const sent:string[]=[];
    let release!:()=>void;
    const ready=new Promise<void>(r=>{release=r;});
    const live=new StaffAILiveUpdates<string>(async value=>{sent.push(value);await ready;},0);
    live.queue('currently sending',true);
    live.queue('stale thinking card',true);
    live.queue('stale tool card',true);
    const finished=live.finish(true);
    release();
    await finished;
    assert.deepEqual(sent,['currently sending']);
});
