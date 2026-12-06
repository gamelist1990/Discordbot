import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from '../src/core/persistence/Database.ts';
import { DotStatusDashboard } from '../src/core/status/DotStatusDashboard.ts';
import { DotStatusTracker } from '../src/core/status/DotStatusStats.ts';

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

function fakeChannel(id: string, editError?: unknown) {
    const sent: Array<{ id: string }> = [];
    const edits: Array<{ id: string; payload: any }> = [];
    const channel = {
        id,
        sent,
        edits,
        send: async (_payload: unknown) => {
            const message = { id: `m${sent.length + 1}` };
            sent.push(message);
            return message;
        },
        messages: {
            edit: async (messageId: string, payload: any) => {
                if (editError) throw editError;
                edits.push({ id: messageId, payload });
            },
        },
    };
    return channel;
}

function fakeClient(channels: Map<string, unknown>) {
    const guild = {
        id: 'g1',
        name: 'テスト',
        channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null },
    };
    return { guilds: { cache: new Map([['g1', guild]]) } };
}

async function setChannel(channelId: string | null) {
    await database.set('g1', 'Guild/g1/anticheat', { dotStatusChannelId: channelId });
}

test('posts once, then reuses the same dashboard message', async () => {
    await withMockDatabase(async () => {
        const channel = fakeChannel('c1');
        await setChannel('c1');
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        const dashboard = new DotStatusDashboard(fakeClient(new Map([['c1', channel]])), tracker);

        await dashboard.tick(1_000);
        assert.equal(channel.sent.length, 1);
        assert.equal(channel.edits.length, 0);

        // 同じ分の待機中は内容が変わらないので編集しない。
        await dashboard.tick(2_000);
        assert.equal(channel.edits.length, 0);

        // 60 秒経過で待機中の表示を更新する。
        await dashboard.tick(62_000);
        assert.equal(channel.edits.length, 1);
        assert.equal(channel.edits[0].id, 'm1');
        assert.equal(channel.sent.length, 1);
    });
});

test('resumes the persisted message id after a restart', async () => {
    await withMockDatabase(async () => {
        const channel = fakeChannel('c1');
        await setChannel('c1');
        await database.set('g1', 'Guild/g1/dot-status-dashboard', {
            version: 1, channelId: 'c1', messageId: 'm-existing', updatedAt: new Date(0).toISOString(),
        });
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        const dashboard = new DotStatusDashboard(fakeClient(new Map([['c1', channel]])), tracker);

        await dashboard.tick(1_000);
        assert.equal(channel.sent.length, 0);
        assert.equal(channel.edits.length, 1);
        assert.equal(channel.edits[0].id, 'm-existing');
    });
});

test('reposts once when the dashboard message was deleted', async () => {
    await withMockDatabase(async () => {
        const channel = fakeChannel('c1', { code: 10008 });
        await setChannel('c1');
        await database.set('g1', 'Guild/g1/dot-status-dashboard', {
            version: 1, channelId: 'c1', messageId: 'm-deleted', updatedAt: new Date(0).toISOString(),
        });
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        const dashboard = new DotStatusDashboard(fakeClient(new Map([['c1', channel]])), tracker);

        await dashboard.tick(1_000);
        assert.equal(channel.sent.length, 1);
        const stored = await database.get<any>('g1', 'Guild/g1/dot-status-dashboard', null);
        assert.equal(stored.messageId, 'm1');
    });
});

test('stops editing after one permission failure instead of spamming', async () => {
    await withMockDatabase(async () => {
        const channel = fakeChannel('c1', { code: 50013 });
        await setChannel('c1');
        await database.set('g1', 'Guild/g1/dot-status-dashboard', {
            version: 1, channelId: 'c1', messageId: 'm-existing', updatedAt: new Date(0).toISOString(),
        });
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        const dashboard = new DotStatusDashboard(fakeClient(new Map([['c1', channel]])), tracker);

        await dashboard.tick(1_000);
        assert.equal(channel.edits.length, 0);
        // 生成が始まっても、壊れたチャンネルへ再試行しない。
        tracker.beginGeneration({ kind: 'dot' }, 1_500);
        await dashboard.tick(2_000);
        await dashboard.tick(4_000);
        assert.equal(channel.sent.length, 0);
        assert.equal(channel.edits.length, 0);
    });
});

test('animates at the 2 second ceiling and skips unchanged ticks', async () => {
    await withMockDatabase(async () => {
        const channel = fakeChannel('c1');
        await setChannel('c1');
        const tracker = new DotStatusTracker();
        await tracker.initialize();
        const handle = tracker.beginGeneration({ kind: 'dot', guildId: 'g1' }, 100_000);
        const dashboard = new DotStatusDashboard(fakeClient(new Map([['c1', channel]])), tracker);

        await dashboard.tick(102_000);
        assert.equal(channel.sent.length, 1);
        await dashboard.tick(104_000);
        assert.equal(channel.edits.length, 1);
        const first = channel.edits[0].payload.embeds[0];
        assert.match(first.fields.find((f: any) => f.name === '状態').value, /生成中/);
        // 2 秒未満は編集しない。
        await dashboard.tick(105_000);
        assert.equal(channel.edits.length, 1);
        // 状態が戻ったら 60 秒を待たずに編集する。
        handle.finish({ inputTokens: 100, outputTokens: 10, generatedSeconds: 1 }, 106_000);
        await dashboard.tick(108_000);
        assert.equal(channel.edits.length, 2);
        assert.match(channel.edits[1].payload.embeds[0].fields[0].value, /待機中/);
    });
});
