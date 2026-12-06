import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { database } from '../src/core/persistence/Database.ts';
import { OpenAIChatManager } from '../src/core/ai/OpenAIChatManager.ts';
import { dotStatusStats } from '../src/core/status/DotStatusStats.ts';

async function withMockDatabase<T>(run: () => Promise<T>): Promise<T> {
    const get = database.get.bind(database), set = database.set.bind(database);
    const store = new Map<string, unknown>();
    (database as any).get = async (guild: string, key: string, fallback: unknown) =>
        store.has(`${guild}/${key}`) ? structuredClone(store.get(`${guild}/${key}`)) : fallback;
    (database as any).set = async (guild: string, key: string, value: unknown) => {
        store.set(`${guild}/${key}`, structuredClone(value));
    };
    try { return await run(); }
    finally { (database as any).get = get; (database as any).set = set; }
}

function managerFor(endpoint: string): OpenAIChatManager {
    const manager = new OpenAIChatManager({ apiEndpoint: endpoint, apiKey: 'test', defaultModel: 'test-model' });
    (manager as any).resolveModelCandidates = async () => ['test-model'];
    (manager as any).resolveAuthCandidates = () => [{ apiEndpoint: endpoint, apiKey: 'test' }];
    return manager;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('dot generateText reports backend usage, prefill timing and decode speed', async () => {
    await withMockDatabase(async () => {
        dotStatusStats.resetForTests();
        const server = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                id: 'x', object: 'chat.completion', created: 0, model: 'test-model',
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
                timings: { prompt_n: 1000, prompt_ms: 500, predicted_n: 50, predicted_ms: 1000, predicted_per_second: 50 },
            }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        try {
            const text = await managerFor(`http://127.0.0.1:${addr.port}`).generateText(
                [{ role: 'user', content: 'hello' }],
                { statusContext: { kind: 'dot', guildId: 'g1', channelId: 'c1' } },
            );
            assert.equal(text, 'ok');
            const snapshot = dotStatusStats.snapshot(Date.now());
            assert.equal(snapshot.totals.generations, 1);
            assert.equal(snapshot.totals.promptTokens, 1000);
            assert.equal(snapshot.totals.completionTokens, 50);
            assert.equal(snapshot.recent.prefillTokensPerSecond, 2000);
            assert.equal(snapshot.recent.decodeTokensPerSecond, 50);
            assert.equal(snapshot.model, 'test-model');
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});

test('staff streamResponseText keeps caller callbacks and reports the measured completion', async () => {
    await withMockDatabase(async () => {
        dotStatusStats.resetForTests();
        const sse = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
        const server = http.createServer(async (req, res) => {
            req.resume();
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(sse({ type: 'response.prefill_progress', done: 2000, total: 9000 }));
            await sleep(70);
            res.write(sse({ type: 'response.prefill_progress', done: 4000, total: 9000 }));
            res.write(sse({ type: 'response.output_text.delta', item_id: 'm', delta: 'ok' }));
            res.end(sse({
                type: 'response.completed',
                response: {
                    id: 'resp', output: [],
                    usage: { input_tokens: 2000, output_tokens: 100, total_tokens: 2100 },
                    timings: { predicted_n: 100, predicted_ms: 2000, predicted_per_second: 50 },
                },
            }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        try {
            const seen: number[] = [];
            let text = '';
            await managerFor(`http://127.0.0.1:${addr.port}`).streamResponseText(
                [{ role: 'user', content: 'go' }],
                delta => { if (delta.type === 'text') text += delta.text; },
                {
                    usageContext: { guildId: 'g1', purpose: 'staff-ai' },
                    onPrefillProgress: info => seen.push(info.done),
                },
            );
            assert.equal(text, 'ok');
            assert.deepEqual(seen, [2000, 4000], 'the original callback must still fire');
            const snapshot = dotStatusStats.snapshot(Date.now());
            assert.equal(snapshot.recent.sampleCount, 1);
            assert.equal(snapshot.recent.decodeTokensPerSecond, 50);
            assert.ok((snapshot.recent.prefillTokensPerSecond ?? 0) > 0, 'two real progress events yield a rate');
            assert.equal(snapshot.totals.generations, 0, 'staff tasks are not counted in the dot totals');
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
