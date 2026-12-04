import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import sharp from 'sharp';
import { classifyContent, ContentSafetyDetector, type AiRequestMetrics } from '../src/core/anticheat/detectors/ContentSafetyDetector.ts';
import { buildBatchModerationRequest, parseBatchVerdicts, withContentBatchScope, flushContentBatches } from '../src/core/anticheat/LfmContentClassifier.ts';
import { config } from '../src/config.ts';
import { lfmResponse } from './fixtures/lfm.ts';

(globalThis as any)._cacheCleanupInterval?.unref?.();
const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });
const verdict = (extra = {}) => ({ suggestive: 0, explicit: 0, harassment: 0, hate: 0, threat: 0, violence: 0,
    spam: 0, explanation: '判定結果', customRuleViolations: [], ...extra });
const response = (results: any[]) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ results }) } }],
    usage: { prompt_tokens: 128, completion_tokens: 40, total_tokens: 168 } }));
const classify = (text: string, channelId = 'channel', timestamp = Date.now(), requests: AiRequestMetrics[] = [], context = '', timeout = 300000,
    scoring?: any, rules = '', guild = 'guild', frames: string[] = []) =>
    withContentBatchScope({ channelId, createdTimestamp: timestamp }, () => classifyContent(text, frames, timeout, false,
        scoring, undefined, requests, rules, context, guild));
async function drain() { await nextTurn(); flushContentBatches(); }

test('batch builder orders newest first with indexed posts, images, one strict scoring schema and shared rubric', () => {
    const body = buildBatchModerationRequest([
        { text: 'old', images: [], createdTimestamp: 1 },
        { text: '', images: ['data:image/png;base64,image'], createdTimestamp: 3 },
        { text: 'middle', images: [], createdTimestamp: 2 },
    ], 'No spoilers', { maxPoints: 10, categories: ['harassment'] });
    const parts = body.messages[1].content as any[];
    assert.match(parts[0].text, /^POST 1:\n画像/);
    assert.equal(parts[1].type, 'image_url');
    assert.equal(parts[2].text, 'POST 2:\nmiddle');
    assert.equal(parts[3].text, 'POST 3:\nold');
    assert.equal(body.model, config.pexAi.contentSafetyModel);
    assert.equal(body.messages.length, 2);
    assert.equal(body.max_tokens, 1920);
    assert.equal(body.temperature, 0);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.response_format.json_schema.strict, true);
    const schema = body.response_format.json_schema.schema;
    assert.deepEqual(schema.required, ['results']);
    assert.ok(schema.properties.results.items.required.includes('post'));
    assert.ok(schema.properties.results.items.required.includes('suggestedPoints'));
    assert.match(String(body.messages[0].content), /NEWEST FIRST/);
    assert.match(String(body.messages[0].content), /NEVER transfer scores/);
    assert.match(String(body.messages[0].content), /repeated across the batch is spam evidence/);
    assert.match(String(body.messages[0].content), /No spoilers/);
    assert.match(String(body.messages[0].content), /suggestedPoints scale/);
    assert.equal(buildBatchModerationRequest(Array(6).fill({ text: '', images: [], createdTimestamp: 1 })).max_tokens, 3200);
});

test('batch parser maps reordered indexes and leaves missing, invalid and duplicate verdicts for fallback', () => {
    const parsed = parseBatchVerdicts(JSON.stringify({ results: [
        verdict({ post: 3, threat: 1 }), verdict({ post: 1, harassment: 0.67 }),
        verdict({ post: 2, explicit: 'bad' }), verdict({ post: 5 }), verdict({ post: '4' }),
        verdict(), verdict({ post: 9 }),
    ] }), 5);
    assert.equal(parsed.get(3)?.threat, 1);
    assert.equal(parsed.get(1)?.harassment, 0.67);
    assert.deepEqual([1, 2, 3, 4, 5].filter(index => !parsed.has(index)), [2, 4]);
    assert.equal(parseBatchVerdicts(JSON.stringify({ results: [verdict({ post: 1 }), verdict({ post: 1 })] }), 1).size, 0);
    assert.throws(() => parseBatchVerdicts('{}', 1));
    assert.throws(() => parseBatchVerdicts('not JSON', 1));
});

test('two same-channel classifyContent calls within the real window produce one fetch and shared metrics', async () => {
    const calls: any[] = [];
    globalThis.fetch = (async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)));
        return response([verdict({ post: 2, harassment: 0.67 }), verdict({ post: 1, threat: 1 })]);
    }) as typeof fetch;
    const oldMetrics: AiRequestMetrics[] = [], newMetrics: AiRequestMetrics[] = [];
    const [old, recent] = await Promise.all([classify('older', 'channel', 1, oldMetrics, 'private context'), classify('newer', 'channel', 2, newMetrics)]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].messages[1].content.map((part: any) => part.text), ['POST 1:\nnewer', 'POST 2:\nolder']);
    assert.ok(!JSON.stringify(calls[0]).includes('private context'));
    assert.equal(old.harassment, 0.67);
    assert.equal(recent.threat, 1);
    assert.equal(oldMetrics.length, 1);
    assert.equal(newMetrics.length, 1);
    assert.equal(oldMetrics[0].batchIndex, 2);
    assert.equal(newMetrics[0].batchIndex, 1);
    for (const metric of [...oldMetrics, ...newMetrics]) {
        assert.equal(metric.batchSize, 2);
        assert.equal(metric.totalTokens, 168);
        assert.equal(metric.status, 200);
        assert.equal(typeof metric.elapsedMs, 'number');
    }
});

test('only a missing/invalid result falls back, preserving its conversationContext and scoring clamp', async () => {
    const bodies: any[] = [];
    globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)); bodies.push(body);
        return bodies.length === 1 ? response([verdict({ post: 1, harassment: 1, suggestedPoints: 99 }), verdict({ post: 2, threat: 2 })])
            : lfmResponse({ threat: 1 });
    }) as typeof fetch;
    const scoring = { maxPoints: 5, categories: ['harassment'] };
    const a = classify('older', 'channel', 1, [], 'fallback context', 300000, scoring);
    const b = classify('newer', 'channel', 2, [], '', 300000, scoring);
    await drain();
    const results = await Promise.all([a, b]);
    assert.equal(bodies.length, 2);
    assert.match(bodies[1].messages[1].content, /fallback context/);
    assert.equal(results[0].threat, 1);
    assert.equal(results[1].suggestedPoints, 5);
});

test('batch HTTP, malformed and truncated failures fall back for every post; persistent failure still rejects', async () => {
    for (const failure of ['http', 'json', 'truncated', 'timeout', 'persistent']) {
        let calls = 0;
        globalThis.fetch = (async () => {
            calls++;
            if (failure === 'persistent') return new Response('{}', { status: 400 });
            if (calls > 1) return lfmResponse({ threat: 1 });
            if (failure === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
            if (failure === 'http') return new Response('{}', { status: 503 });
            if (failure === 'json') return new Response('invalid');
            return new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] }));
        }) as typeof fetch;
        const promises = [classify('a'), classify('b')];
        const outcomes = Promise.allSettled(promises);
        await drain();
        for (const outcome of await outcomes) {
            assert.equal(outcome.status, failure === 'persistent' ? 'rejected' : 'fulfilled');
            if (outcome.status === 'fulfilled') assert.equal(outcome.value.threat, 1);
        }
        assert.equal(calls, 3);
    }
});

test('batch keys isolate channels, guilds, custom rules and scoring signatures', async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return lfmResponse(); }) as typeof fetch;
    const promises = [classify('a'), classify('b', 'other'), classify('c', 'channel', 1, [], '', 300000, undefined, 'rule'),
        classify('d', 'channel', 1, [], '', 300000, { maxPoints: 5, categories: ['hate'] }),
        classify('e', 'channel', 1, [], '', 300000, undefined, '', 'other-guild')];
    await drain(); await Promise.all(promises);
    assert.equal(calls, 5);
});

test('six posts flush immediately and FIFO scheduling never exceeds two HTTP slots', async () => {
    const bodies: any[] = [], release: Array<() => void> = [];
    let active = 0, maximum = 0;
    globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)); bodies.push(body);
        active++; maximum = Math.max(maximum, active);
        await new Promise<void>(resolve => release.push(resolve)); active--;
        return response(Array.from({ length: 6 }, (_, i) => verdict({ post: i + 1 })));
    }) as typeof fetch;
    const promises = ['a', 'b', 'c', 'd'].flatMap(channel => Array.from({ length: 6 }, (_, i) => classify(channel + i, channel, i)));
    await nextTurn();
    assert.equal(bodies.length, 2);
    release.shift()!(); await nextTurn();
    assert.equal(bodies.length, 3);
    assert.match(bodies[2].messages[1].content[0].text, /c5/);
    release.shift()!(); await nextTurn();
    assert.equal(bodies.length, 4);
    release.splice(0).forEach(resolve => resolve());
    await Promise.all(promises);
    assert.equal(maximum, 2);
});

test('a fifth attached image flushes the existing batch before starting another', async () => {
    const png = `data:image/png;base64,${(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer()).toString('base64')}`;
    const bodies: any[] = [];
    globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)); bodies.push(body);
        return body.response_format.json_schema.schema.properties.results ? response([1, 2, 3, 4].map(post => verdict({ post }))) : lfmResponse();
    }) as typeof fetch;
    // Await preparation without waiting for classification to finish.
    const promises: Promise<any>[] = [];
    for (let i = 0; i < 5; i++) { promises.push(classify(`image${i}`, 'images', i, [], '', 300000, undefined, '', 'guild', [png])); await new Promise(resolve => setTimeout(resolve, 10)); }
    await drain(); await Promise.all(promises);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].messages[1].content.filter((part: any) => part.type === 'image_url').length, 4);
});

test('a short remaining budget flushes immediately rather than waiting for the window', async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return lfmResponse(); }) as typeof fetch;
    await classify('urgent', 'channel', 1, [], '', 14000);
    assert.equal(calls, 1);
});

test('a post expires while queued without making a late HTTP request', async () => {
    const release: Array<() => void> = [];
    let calls = 0;
    globalThis.fetch = (async () => {
        calls++;
        await new Promise<void>(resolve => release.push(resolve));
        return lfmResponse();
    }) as typeof fetch;
    const a = classify('a', 'a', 1, [], '', 14000);
    const b = classify('b', 'b', 1, [], '', 14000);
    await nextTurn();
    await assert.rejects(classify('expire', 'c', 1, [], '', 20), /deadline exceeded/);
    assert.equal(calls, 2);
    release.splice(0).forEach(resolve => resolve());
    await Promise.all([a, b]);
});

test('detector admits six posts and preserves repeated occurrences as independent batch targets', async () => {
    let calls = 0;
    globalThis.fetch = (async (_url, init) => {
        calls++;
        const body = JSON.parse(String(init?.body));
        assert.equal(body.response_format.json_schema.schema.properties.results.minItems, 6);
        const parts = body.messages[1].content;
        assert.equal(parts.filter((part: any) => part.text?.endsWith('repeated template')).length, 2);
        return response(Array.from({ length: 6 }, (_, i) => verdict({ post: i + 1 })));
    }) as typeof fetch;
    const detector = new ContentSafetyDetector();
    const context: any = { guildId: 'detector-guild', settings: { detectors: { contentSafety: { enabled: true,
        config: { scanText: 1, scanImages: 0, similarCache: 0 } } } } };
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => detector.detect({
        id: String(i), channelId: 'detector-channel', createdTimestamp: i + 1, content: i < 2 ? 'repeated template' : `unique ${i}`,
        editedTimestamp: null, attachments: new Map(), embeds: [],
    } as any, context)));
    assert.equal(calls, 1);
    assert.equal(results.length, 6);
    for (const result of results) assert.equal(result.metadata?.requests[0].batchSize, 6);
});
