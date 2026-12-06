import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from '../src/core/persistence/Database.ts';
import {
    DOT_STATUS_WINDOW_SIZE,
    DotStatusTracker,
    promptTimingOf,
} from '../src/core/status/DotStatusStats.ts';

/** database をインメモリ Map に差し替える（tests/ai-usage-metrics.test.ts と同じ流儀）。 */
async function withMockDatabase<T>(run: (store: Map<string, unknown>) => Promise<T>): Promise<T> {
    const get = database.get.bind(database), set = database.set.bind(database);
    const store = new Map<string, unknown>();
    (database as any).get = async (guild: string, key: string, fallback: unknown) =>
        store.has(`${guild}/${key}`) ? structuredClone(store.get(`${guild}/${key}`)) : fallback;
    (database as any).set = async (guild: string, key: string, value: unknown) => {
        store.set(`${guild}/${key}`, structuredClone(value));
    };
    try { return await run(store); }
    finally { (database as any).get = get; (database as any).set = set; }
}

test('rolling average uses only the last 20 completed generations', async () => {
    await withMockDatabase(async () => {
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        for (let i = 1; i <= 25; i += 1) {
            const handle = tracker.beginGeneration({ kind: 'dot' }, i * 10_000);
            handle.finish({ outputTokens: 10, generatedSeconds: 1, prefillTokensPerSecond: i }, i * 10_000 + 500);
        }
        const snapshot = tracker.snapshot(300_000);
        assert.equal(snapshot.recent.sampleCount, DOT_STATUS_WINDOW_SIZE);
        // 直前 20 件は prefill 6..25。平均は 15.5。
        assert.equal(snapshot.recent.prefillTokensPerSecond, 15.5);
        assert.equal(snapshot.recent.decodeTokensPerSecond, 10);
        assert.equal(snapshot.recent.latencyMs, 500);
        assert.equal(snapshot.totals.generations, 25);
    });
});

test('missing measurements stay null and are omitted from averages', async () => {
    await withMockDatabase(async () => {
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        // usage も prefill 進捗も無い生成: 回数とレイテンシだけが実測できる。
        tracker.beginGeneration({ kind: 'dot' }, 1_000).finish(undefined, 3_000);
        const snapshot = tracker.snapshot(10_000);
        assert.equal(snapshot.recent.sampleCount, 1);
        assert.equal(snapshot.recent.prefillTokensPerSecond, null);
        assert.equal(snapshot.recent.decodeTokensPerSecond, null);
        assert.equal(snapshot.recent.latencyMs, 2_000);
        assert.equal(snapshot.totals.generations, 1);
        assert.equal(snapshot.totals.usageSamples, 0);
        assert.equal(snapshot.totals.promptTokens, 0);
        assert.equal(snapshot.totals.completionTokens, 0);
    });
});

test('subagent generations enter rolling averages but not dot totals', async () => {
    await withMockDatabase(async () => {
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        tracker.beginGeneration({ kind: 'dot' }, 0)
            .finish({ outputTokens: 10, generatedSeconds: 1, prefillTokensPerSecond: 10 }, 500);
        tracker.beginGeneration({ kind: 'subagent' }, 1_000)
            .finish({ outputTokens: 20, generatedSeconds: 2, prefillTokensPerSecond: 20 }, 1_500);
        const snapshot = tracker.snapshot(2_000);
        assert.equal(snapshot.recent.sampleCount, 2, 'subagent sample is in the rolling window');
        assert.equal(snapshot.recent.prefillTokensPerSecond, 15);
        assert.equal(snapshot.totals.generations, 1, 'only dot increments dot totals');
        assert.equal(snapshot.totals.completionTokens, 10);
        assert.equal(snapshot.totals.usageSamples, 1);
    });
});

test('observed prefill progress produces a measured rate (not an estimate)', async () => {
    await withMockDatabase(async () => {
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        const handle = tracker.beginGeneration({ kind: 'staff' }, 0);
        handle.notePrefill({ done: 100, total: 1_000 }, 0);
        handle.notePrefill({ done: 600, total: 1_000 }, 1_000);
        const active = tracker.snapshot(1_500).active;
        assert.equal(active?.prefill?.percent, 60);
        assert.equal(active?.prefill?.tokensPerSecond, 500);
        handle.finish(undefined, 2_000);
        const snapshot = tracker.snapshot(2_000);
        assert.equal(snapshot.recent.prefillTokensPerSecond, 500);
        // スタッフタスクは窓平均に入るが、dot 累計には入らない。
        assert.equal(snapshot.totals.generations, 0);
    });
});

test('usage counters accumulate only when the gateway reports usage', async () => {
    await withMockDatabase(async () => {
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        tracker.beginGeneration({ kind: 'dot' }).finish({
            inputTokens: 1_200, outputTokens: 80, model: 'gemma-test',
        }, 1_000);
        tracker.beginGeneration({ kind: 'dot' }).finish(undefined, 2_000);
        tracker.beginGeneration({ kind: 'staff' }).finish({ inputTokens: 999, outputTokens: 99 }, 3_000);
        const snapshot = tracker.snapshot(4_000);
        assert.equal(snapshot.totals.generations, 2);
        assert.equal(snapshot.totals.usageSamples, 1);
        assert.equal(snapshot.totals.promptTokens, 1_200);
        assert.equal(snapshot.totals.completionTokens, 80);
        assert.equal(snapshot.model, 'gemma-test');
    });
});

test('totals survive a restart through the Database wrapper', async () => {
    await withMockDatabase(async (store) => {
        const first = new DotStatusTracker();
        await first.initialize();
        first.beginGeneration({ kind: 'dot' }).finish({
            inputTokens: 500, outputTokens: 40, prefillTokensPerSecond: 900,
        }, 1_000);
        await first.flush();
        assert.ok(store.size > 0);

        const second = new DotStatusTracker();
        await second.initialize();
        const snapshot = second.snapshot(2_000);
        assert.equal(snapshot.totals.generations, 1);
        assert.equal(snapshot.totals.usageSamples, 1);
        assert.equal(snapshot.totals.promptTokens, 500);
        assert.equal(snapshot.totals.completionTokens, 40);
        // 窓平均はメモリ内のみ（再起動後は空）だが、累計は保持される。
        assert.equal(snapshot.recent.sampleCount, 0);
    });
});

test('promptTimingOf reads only explicit backend prompt timing', () => {
    assert.deepEqual(promptTimingOf({ prompt_n: 1000, prompt_ms: 500 }), {
        tokens: 1000, elapsedMs: 500, tokensPerSecond: 2000,
    });
    assert.equal(promptTimingOf({ prompt_n: 1000, prompt_ms: 500, prompt_per_second: 1800 })?.tokensPerSecond, 1800);
    assert.equal(promptTimingOf({ predicted_ms: 500 }), null);
    assert.equal(promptTimingOf(null), null);
    assert.equal(promptTimingOf({ prompt_n: 1234 }), null);
});

test('only the most recent active generation is exposed', async () => {
    await withMockDatabase(async () => {
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        tracker.beginGeneration({ kind: 'dot', guildId: 'g1' }, 1_000);
        tracker.beginGeneration({ kind: 'staff', guildId: 'g2' }, 2_000);
        const snapshot = tracker.snapshot(4_000);
        assert.equal(snapshot.active?.guildId, 'g2');
        assert.equal(snapshot.active?.elapsedMs, 2_000);
    });
});
