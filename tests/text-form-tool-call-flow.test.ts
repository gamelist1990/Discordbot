import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { ChatGPTClient } from '../src/core/ai/ChatGPTClient.ts';

function sendEvent(response: http.ServerResponse, event: Record<string, unknown>): void {
    response.write(`event: ${event.type}\n`);
    response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function sendSse(response: http.ServerResponse, events: Array<Record<string, unknown>>): void {
    response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
    });
    for (const event of events) sendEvent(response, event);
    response.write('data: [DONE]\n\n');
    response.end();
}

async function readBody(request: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('text-form tool call becomes a real Responses tool call and its JSON block is stripped', async () => {
    const requests: any[] = [];
    const toolArgs: any[] = [];
    const server = http.createServer(async (request, response) => {
        if (request.url === '/models') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model', created: 0, owned_by: 'test' }] }));
            return;
        }
        if (request.url !== '/responses' || request.method !== 'POST') {
            response.writeHead(404).end();
            return;
        }
        const body = await readBody(request);
        requests.push(body);
        if (requests.length === 1) {
            const text = 'search_manga を使って探してみるね\n```json\n'
                + '{"tool_name":"search_manga","params":{"query":"転生 武術","limit":5}}'
                + '\n```';
            sendSse(response, [
                { type: 'response.created', response: { id: 'resp_1' }, sequence_number: 0 },
                { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text, sequence_number: 1 },
                {
                    type: 'response.completed',
                    response: {
                        id: 'resp_1',
                        status: 'completed',
                        output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
                        usage: {
                            input_tokens: 400, input_tokens_details: { cached_tokens: 100 },
                            output_tokens: 40, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 440,
                        },
                    },
                    timings: { prompt_n: 300, prompt_ms: 1500, cache_n: 100, predicted_n: 40, predicted_ms: 800, predicted_per_second: 50 },
                    sequence_number: 2,
                },
            ]);
            return;
        }
        sendSse(response, [
            { type: 'response.created', response: { id: 'resp_2' }, sequence_number: 0 },
            { type: 'response.output_text.delta', item_id: 'msg_2', output_index: 0, content_index: 0, delta: '検索したよ', sequence_number: 1 },
            { type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [] }, sequence_number: 2 },
        ]);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
        const client = new ChatGPTClient({
            apiEndpoint: `http://127.0.0.1:${address.port}`,
            apiKey: 'test-key',
            defaultModel: 'test-model',
        });
        client.registerTool({
            type: 'function',
            function: {
                name: 'search_manga',
                description: '漫画を検索する',
                parameters: {
                    type: 'object',
                    properties: { query: { type: 'string' }, limit: { type: 'number' } },
                    required: ['query'],
                },
            },
        }, async (args: any) => {
            toolArgs.push(args);
            return { results: ['作品A'] };
        });

        const textDeltas: string[] = [];
        const usages: any[] = [];
        const timings: any[] = [];
        await client.streamResponse(
            [{ role: 'user', content: '転生 武術の漫画を探して' }],
            (delta) => {
                if (delta.type === 'text') textDeltas.push(delta.text);
                if (delta.type === 'usage') usages.push(delta);
            },
            {
                model: 'test-model',
                suppressToolTurnText: true,
                onPrefillTiming: (info) => timings.push(info),
            },
        );

        assert.deepEqual(toolArgs, [{ query: '転生 武術', limit: 5 }]);
        assert.equal(requests.length, 2);
        const call = requests[1].input.find((item: any) => item?.type === 'function_call');
        assert.equal(call?.name, 'search_manga');
        assert.deepEqual(JSON.parse(call?.arguments ?? '{}'), { query: '転生 武術', limit: 5 });
        assert.ok(requests[1].input.some((item: any) => item?.type === 'function_call_output'));
        // The model's JSON block never reaches the user as answer text.
        const visible = textDeltas.join('');
        assert.equal(visible.includes('tool_name'), false);
        assert.equal(visible.includes('```'), false);
        assert.match(visible, /検索したよ/);
        // Problem 1: usage and prompt timing from the same stream reach the caller.
        assert.equal(usages[0]?.inputTokens, 400);
        assert.equal(usages[0]?.outputTokens, 40);
        assert.equal(usages[0]?.cachedInputTokens, 100);
        assert.deepEqual(timings[0], { round: 0, tokens: 300, elapsedMs: 1500, tokensPerSecond: 200 });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('chat completions chunks also forward backend prompt timing and usage', async () => {
    const server = http.createServer(async (request, response) => {
        if (request.url === '/models') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model', created: 0, owned_by: 'test' }] }));
            return;
        }
        if (request.url !== '/chat/completions') { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const base = { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test-model' };
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'こんにちは' } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({
            ...base,
            choices: [],
            usage: { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930 },
            timings: { cache_n: 300, prompt_n: 600, prompt_ms: 2000, predicted_n: 30, predicted_ms: 1500, predicted_per_second: 20 },
        })}\n\n`);
        response.write('data: [DONE]\n\n');
        response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
        const client = new ChatGPTClient({
            apiEndpoint: `http://127.0.0.1:${address.port}`,
            apiKey: 'test-key',
            defaultModel: 'test-model',
        });
        const timings: any[] = [];
        const chunks: any[] = [];
        await client.streamMessage([{ role: 'user', content: 'x' }], (chunk) => chunks.push(chunk), {
            model: 'test-model',
            includeUsage: true,
            onPrefillTiming: (info) => timings.push(info),
        });
        assert.deepEqual(timings[0], { round: 0, tokens: 600, elapsedMs: 2000, tokensPerSecond: 300 });
        const usage = chunks.find((chunk) => chunk.usage)?.usage;
        assert.deepEqual(usage, { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930 });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('unknown tool names are not converted (behavior unchanged)', async () => {
    const server = http.createServer(async (request, response) => {
        if (request.url === '/models') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model', created: 0, owned_by: 'test' }] }));
            return;
        }
        if (request.url !== '/responses') { response.writeHead(404).end(); return; }
        const body = await readBody(request);
        if (body.input.some((item: any) => item?.type === 'function_call')) {
            assert.fail('an unknown text-form tool must not be executed');
        }
        const text = '```json\n{"tool_name":"search_anime","params":{"query":"x"}}\n```';
        sendSse(response, [
            { type: 'response.created', response: { id: 'resp_1' }, sequence_number: 0 },
            { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text, sequence_number: 1 },
            { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] }, sequence_number: 2 },
        ]);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
        const client = new ChatGPTClient({
            apiEndpoint: `http://127.0.0.1:${address.port}`,
            apiKey: 'test-key',
            defaultModel: 'test-model',
        });
        client.registerTool({
            type: 'function',
            function: { name: 'search_manga', description: 'x', parameters: { type: 'object', properties: {} } },
        }, async () => 'ok');
        let text = '';
        await client.streamResponse([{ role: 'user', content: 'x' }], (delta) => {
            if (delta.type === 'text') text += delta.text;
        }, { model: 'test-model', suppressToolTurnText: true });
        assert.match(text, /search_anime/);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('response.incomplete still delivers usage and prompt timing', async () => {
    const server = http.createServer(async (request, response) => {
        if (request.url === '/models') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model', created: 0, owned_by: 'test' }] }));
            return;
        }
        if (request.url !== '/responses') { response.writeHead(404).end(); return; }
        sendSse(response, [
            { type: 'response.created', response: { id: 'resp_1' }, sequence_number: 0 },
            { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: '途中まで', sequence_number: 1 },
            {
                type: 'response.incomplete',
                response: {
                    id: 'resp_1', status: 'incomplete',
                    incomplete_details: { reason: 'max_output_tokens' },
                    output: [],
                    usage: {
                        input_tokens: 500, input_tokens_details: { cached_tokens: 0 },
                        output_tokens: 128, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 628,
                    },
                },
                timings: { prompt_n: 500, prompt_ms: 2500, predicted_n: 128, predicted_ms: 4000, predicted_per_second: 32 },
                sequence_number: 2,
            },
        ]);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
        const client = new ChatGPTClient({
            apiEndpoint: `http://127.0.0.1:${address.port}`,
            apiKey: 'test-key',
            defaultModel: 'test-model',
        });
        const usages: any[] = [];
        const timings: any[] = [];
        let text = '';
        await client.streamResponse([{ role: 'user', content: 'x' }], (delta) => {
            if (delta.type === 'usage') usages.push(delta);
            if (delta.type === 'text') text += delta.text;
        }, { model: 'test-model', onPrefillTiming: (info) => timings.push(info) });
        assert.equal(text, '途中まで');
        assert.equal(usages[0]?.inputTokens, 500);
        assert.equal(usages[0]?.outputTokens, 128);
        assert.deepEqual(timings[0], { round: 0, tokens: 500, elapsedMs: 2500, tokensPerSecond: 200 });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
