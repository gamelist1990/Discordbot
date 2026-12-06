import test from 'node:test';
import assert from 'node:assert/strict';
import { StaffAIStreamState, formatPrefillProgress } from '../src/commands/staff/subcommands/StaffAIStreamState.ts';
import http from 'node:http';
import { stripDiscordStreamMetadata } from '../src/core/ai/AIConversationHistory.ts';
import { ChatGPTClient, estimatePromptTokensFromPayload, prefillTimingOf } from '../src/core/ai/ChatGPTClient.ts';

test('first-output waiting message uses only actual elapsed time, never inferred progress', () => {
    assert.equal(formatPrefillProgress(12000, 0), null);
    assert.equal(formatPrefillProgress(12000, 400), null);
    assert.equal(formatPrefillProgress(1500, 5000), '⏳ AIからの初回出力を待機中（5秒経過）');
    assert.equal(formatPrefillProgress(12000, 5000), '⏳ AIからの初回出力を待機中（5秒経過）');
    assert.equal(formatPrefillProgress(12000, 60000), '⏳ AIからの初回出力を待機中（60秒経過）');
    assert.doesNotMatch(formatPrefillProgress(12000, 60000)!, /%|推定|toks|▓|░/);
});

test('estimatePromptTokensFromPayload handles chat and responses payloads', () => {
    const chat = estimatePromptTokensFromPayload({ messages: [{ role: 'user', content: 'あ'.repeat(10000) }] });
    assert.ok(chat > 4000 && chat < 6500, `chat estimate ${chat}`);
    const responses = estimatePromptTokensFromPayload({ instructions: 'x'.repeat(2000), input: [{ type: 'message', content: 'y'.repeat(6000) }] });
    assert.ok(responses > 3000 && responses < 4500, `responses estimate ${responses}`);
    assert.equal(estimatePromptTokensFromPayload(null), 0);
    assert.equal(estimatePromptTokensFromPayload({}), 0);
});

test('stream state shows real elapsed waiting until actual output, not role-only SSE', () => {
    const state = new StaffAIStreamState(false, true);
    state.notePrefillStart(500);
    (state as any).prefill.startedAt -= 5000;
    assert.match(state.renderDiscord(false).embeds[0]?.description ?? '', /初回出力を待機中/,
        'small prompts still show a truthful waiting state');

    state.notePrefillStart(12431);
    (state as any).prefill.startedAt -= 5300;
    const waiting = state.renderDiscord(false);
    assert.match(waiting.embeds[0]?.description ?? '', /⏳ AIからの初回出力を待機中（5秒経過）/);
    state.consume({ choices: [{ delta: { role: 'assistant' } }] } as any);
    assert.match(state.renderDiscord(false).embeds[0]?.description ?? '', /初回出力を待機中/,
        'role-only SSE must not falsely end waiting');

    state.consumeResponse({ type: 'usage', inputTokens: 1, outputTokens: 0 } as any);
    assert.match(state.renderDiscord(false).embeds[0]?.description ?? '', /初回出力を待機中/,
        'usage-only SSE must not end prefill waiting');
    state.consumeResponse({ type: 'text', text: 'こんにちは' } as any);
    const generating = state.renderDiscord(false);
    assert.ok(!generating.embeds[0]?.description?.includes('初回出力を待機中'),
        'the estimate must disappear once generation starts');
    assert.ok(!state.renderDiscord(true).embeds[0]?.description?.includes('初回出力を待機中'),
        'the estimate must not leak into the completed card');
});

test('real backend prefill progress renders a measured bar, never for the elapsed fallback', () => {
    const line = formatPrefillProgress(0, 5000, { done: 4109, total: 9031 });
    assert.equal(line, '⏳ Prefill 中 ████░░░░░░ 45%（4,109 / 9,031 tok・5秒経過）');
    assert.equal(formatPrefillProgress(0, 12000, { done: 9031, total: 9031 }),
        '⏳ Prefill 中 ██████████ 100%（9,031 / 9,031 tok・12秒経過）');
    // done is clamped to total; a zero/empty total falls back to elapsed-only.
    assert.equal(formatPrefillProgress(0, 5000, { done: 99999, total: 9031 }),
        '⏳ Prefill 中 ██████████ 100%（9,031 / 9,031 tok・5秒経過）');
    assert.equal(formatPrefillProgress(0, 5000, { done: 0, total: 0 }),
        '⏳ AIからの初回出力を待機中（5秒経過）');
    assert.equal(formatPrefillProgress(0, 300, null), null);
});

test('stream state shows real prefill progress until the first real output', () => {
    const state = new StaffAIStreamState(false, true);
    state.notePrefillStart(9031);
    state.notePrefillProgress(4109, 9031);
    const waiting = state.renderDiscord(false);
    assert.match(waiting.embeds[0]?.description ?? '', /Prefill 中 ████░░░░░░ 45%（4,109 \/ 9,031 tok/);
    state.notePrefillProgress(9031, 9031);
    assert.match(state.renderDiscord(false).embeds[0]?.description ?? '', /100%/);
    state.consume({ choices: [{ delta: { content: 'answer' } }] } as any);
    assert.doesNotMatch(state.renderDiscord(false).embeds[0]?.description ?? '', /Prefill 中/);
});

test('two backend count events may show receipt-delta throughput, with no estimate from a single or duplicate event', () => {
    const state = new StaffAIStreamState(true, true);
    state.notePrefillStart(99_999, 0, 1_000);
    state.notePrefillProgress(1_000, 9_000, 0, 2_000);
    assert.doesNotMatch(state.renderDiscord(false).embeds[0]?.description ?? '', /tok\/s/);
    state.notePrefillProgress(1_000, 9_000, 0, 2_200); // repeated count must not change the measuring point
    state.notePrefillProgress(900, 9_000, 0, 2_300); // stale
    state.notePrefillProgress(3_030, 9_000, 0, 2_500);
    assert.match(state.renderDiscord(false).embeds[0]?.description ?? '', /4,060 tok\/s（受信差分）/);
    state.notePrefillTiming({tokens:6_000, elapsedMs:1_500, tokensPerSecond:4_000}, 0);
    state.consumeResponse({type:'text', text:'first'} as any);
    state.notePrefillStart(42, 1, 3_000);
    state.notePrefillProgress(100, 100, 1, 3_200);
    state.notePrefillTiming({tokens:100, elapsedMs:200, tokensPerSecond:500}, 1);
    state.consumeResponse({type:'usage',inputTokens:1,outputTokens:20,generatedSeconds:1} as any);
    const final = state.renderDiscord(true).embeds[0];
    assert.match(final?.description ?? '', /Prefill #1 · 6,000 tok · 1\.50秒 · 4,000 tok\/s（バックエンド計測）/);
    assert.match(final?.description ?? '', /Prefill #2 · 100 tok · 0\.20秒 · 500 tok\/s（バックエンド計測）/);
    assert.doesNotMatch(final?.description ?? '', /4,060|99,999/);
    assert.match(final?.footer?.text ?? '', /出力 20\.0 toks\/s/);
});

test('prefill timing parses only backend prompt timing, never predicted timing or malformed numbers', () => {
    assert.deepEqual(prefillTimingOf({ prompt_n:6090,prompt_ms:1500,predicted_per_second:34 }),
        { tokens:6090,elapsedMs:1500,tokensPerSecond:4060 });
    assert.deepEqual(prefillTimingOf({ prompt_n:6090,prompt_per_second:4010,prompt_ms:1500 }),
        { tokens:6090,elapsedMs:1500,tokensPerSecond:4010 });
    assert.equal(prefillTimingOf({prompt_n:Infinity,prompt_ms:-10,predicted_per_second:4060}),null);
    assert.equal(prefillTimingOf({prompt_n:0,prompt_ms:0,prompt_per_second:0}),null);
});

test('Chat and Responses SSE forward nonstandard progress and real prefill timings separately', async () => {
    const sse=(event: unknown)=>`data: ${JSON.stringify(event)}\n\n`;
    const server=http.createServer((req,res)=>{
        req.resume();
        res.writeHead(200,{'content-type':'text/event-stream'});
        if (req.url?.endsWith('/chat/completions')) {
            res.write(sse({strata:{prefill:{done:4060,total:8120}}})); // intentionally without choices
            res.write(sse({id:'chat-x',object:'chat.completion.chunk',created:0,model:'test-model',
                choices:[{index:0,delta:{content:'chat ok'},finish_reason:'stop'}],
                timings:{prompt_n:8120,prompt_ms:2000,predicted_per_second:51}}));
            res.end('data: [DONE]\n\n');
        } else {
            res.write(sse({type:'response.prefill_progress',done:2000,total:9000}));
            res.write(sse({type:'response.output_text.delta',item_id:'msg',delta:'responses ok'}));
            res.end(sse({type:'response.completed',response:{id:'resp',output:[],
                timings:{prompt_n:4000,prompt_per_second:4000,prompt_ms:1000}}}));
        }
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const addr=server.address();
    assert.ok(addr && typeof addr!=='string');
    const endpoint=`http://127.0.0.1:${addr.port}`;
    const client=new ChatGPTClient({apiEndpoint:endpoint,apiKey:'test',defaultModel:'test-model'});
    (client as any).resolveModelCandidates=async()=>['test-model'];
    (client as any).resolveAuthCandidates=()=>[{apiEndpoint:endpoint,apiKey:'test'}];
    try {
        const messages=[{role:'user' as const,content:'go'}];
        for (const mode of ['chat','responses']) {
            let output='';
            const starts:number[]=[], counts:number[][]=[], rates:number[][]=[];
            const options={model:'test-model',strictModel:true,
                onPrefillStart: (p:{round:number})=>starts.push(p.round),
                onPrefillProgress: (p:{round:number;done:number;total:number})=>counts.push([p.round,p.done,p.total]),
                onPrefillTiming: (p:{round:number;tokensPerSecond?:number})=>rates.push([p.round,p.tokensPerSecond??-1]),
            };
            if (mode==='chat') {
                await client.streamMessage(messages, chunk=>{output+=chunk.choices?.[0]?.delta?.content??'';},options);
                assert.deepEqual(counts,[[0,4060,8120]]);
                assert.deepEqual(rates,[[0,4060]]);
            } else {
                await client.streamResponse(messages,delta=>{if(delta.type==='text')output+=delta.text;},options);
                assert.deepEqual(counts,[[0,2000,9000]]);
                assert.deepEqual(rates,[[0,4000]]);
            }
            assert.deepEqual(starts,[0]);
            assert.equal(output,`${mode} ok`);
        }
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
});

test('prefill diagnostics do not leak from plain Discord content into AI history', () => {
    const state = new StaffAIStreamState(false);
    state.notePrefillStart(0);
    state.notePrefillTiming({tokens:8120,elapsedMs:2000,tokensPerSecond:4060});
    assert.match(state.render(false,'回答'), /4,060 tok\/s/);
    assert.equal(stripDiscordStreamMetadata(state.render(true,'回答')), '回答');
    assert.equal(stripDiscordStreamMetadata('Prefill #1 · 用語の説明'), 'Prefill #1 · 用語の説明');
});

test('layer activity updates a stalled bar without inventing completed tokens', () => {
    const state = new StaffAIStreamState(false, true);
    state.notePrefillStart(8000);
    state.notePrefillProgress(4096, 8000, 0, Date.now(), { index: 2, count: 40 });
    state.notePrefillProgress(4096, 8000, 0, Date.now(), { index: 8, count: 40 });
    assert.match(state.renderDiscord(false).embeds[0]?.description ?? '', /51%.*4,096 \/ 8,000.*層 8\/40 処理中/);
    state.notePrefillProgress(8000, 8000);
    assert.doesNotMatch(state.renderDiscord(false).embeds[0]?.description ?? '', /層 /);
});
