import test from 'node:test';
import assert from 'node:assert/strict';
import { ThreadCreationGuard } from '../src/core/anticheat/ThreadCreationGuard.ts';
import { AntiCheatManager } from '../src/core/anticheat/AntiCheatManager.ts';
import { DEFAULT_ANTICHEAT_SETTINGS } from '../src/core/anticheat/types.ts';
import { CacheManager } from '../src/utils/CacheManager.ts';

(globalThis as any)._cacheCleanupInterval?.unref?.();
const time = Date.now();

test('thread creation: only newly tracked IDs count, with rolling windows', async t => {
    CacheManager.clear();
    t.after(() => CacheManager.clear());
    const guard = new ThreadCreationGuard();
    for (let i = 0; i < 3; i++) {
        assert.equal(guard.observe('g1', 'owner1', String(i), time + i * 1000).violate, false);
    }
    assert.equal(guard.observe('g1', 'owner1', '2', time + 4000).violate, false);
    assert.equal(guard.observe('g1', 'owner2', 'other', time + 4000).violate, false);
    assert.equal(guard.observe('g1', 'owner1', '3', time + 4000).violate, true);
    assert.equal(guard.observe('g1', 'owner1', '3', time + 5000).violate, false);
    assert.equal(guard.observe('g1', 'owner1', 'after', time + 125_000).violate, false);
});

const makeThread = (id: string, overrides: Record<string, any> = {}) => {
    const member = { user: { bot: false }, roles: { cache: new Map() } };
    const guild = {
        id: 'g-create', members: { cache: new Map([['u-create', member]]), fetch: async () => member },
        channels: { cache: new Map() }
    };
    const state = { deleted: false };
    const thread = {
        id, name: 'new post ' + id, ownerId: 'u-create', parentId: 'parent-1',
        guild,
        delete: async () => { state.deleted = true; },
        ...overrides
    };
    return { thread, state };
};

test('threadCreate manager deletes only new threads after the threshold, and writes audit log', async t => {
    CacheManager.clear();
    t.after(() => CacheManager.clear());
    const manager = new AntiCheatManager();
    const settings = structuredClone(DEFAULT_ANTICHEAT_SETTINGS);
    settings.enabled = true;
    manager.getSettings = async () => settings;
    manager.setSettings = async () => undefined;
    (manager as any).fetchLogChannel = async () => null;
    for (let i = 0; i < 3; i++) {
        const { thread, state } = makeThread('create-' + i);
        assert.equal(await manager.onThreadCreate(thread as any, true), false);
        assert.equal(state.deleted, false);
    }
    const duplicate = makeThread('create-0');
    assert.equal(await manager.onThreadCreate(duplicate.thread as any, true), false);
    const { thread: archived, state: archivedState } = makeThread('created-before-bot-joined');
    assert.equal(await manager.onThreadCreate(archived as any, false), false);
    assert.equal(archivedState.deleted, false);
    const { thread: fourth, state } = makeThread('create-3');
    assert.equal(await manager.onThreadCreate(fourth as any, true), true);
    assert.equal(state.deleted, true);
    assert.equal(settings.recentLogs.at(-1)?.detector, 'threadCreationSpam');
    assert.equal(settings.recentLogs.at(-1)?.scoreDelta, 0);
});

test('threadCreate manager honors global and parent channel exclusions', async t => {
    CacheManager.clear();
    t.after(() => CacheManager.clear());
    const manager = new AntiCheatManager();
    const settings = structuredClone(DEFAULT_ANTICHEAT_SETTINGS);
    settings.enabled = true;
    settings.excludedChannels = ['parent-1'];
    manager.getSettings = async () => settings;
    manager.setSettings = async () => undefined;
    (manager as any).fetchLogChannel = async () => null;
    for (let i = 0; i < 8; i++) {
        const { thread, state } = makeThread('excluded-' + i);
        assert.equal(await manager.onThreadCreate(thread as any, true), false);
        assert.equal(state.deleted, false);
    }
    assert.equal(settings.recentLogs.length, 0);
});

test('threadCreate manager honors autoDelete off but still records the violation', async t => {
    CacheManager.clear();
    t.after(() => CacheManager.clear());
    const manager = new AntiCheatManager();
    const settings = structuredClone(DEFAULT_ANTICHEAT_SETTINGS);
    settings.enabled = true;
    settings.autoDelete.enabled = false;
    manager.getSettings = async () => settings;
    manager.setSettings = async () => undefined;
    (manager as any).fetchLogChannel = async () => null;
    for (let i = 0; i < 4; i++) {
        const { thread, state } = makeThread('quiet-' + i);
        await manager.onThreadCreate(thread as any, true);
        assert.equal(state.deleted, false);
    }
    assert.equal(settings.recentLogs.at(-1)?.detector, 'threadCreationSpam');
    assert.equal(settings.recentLogs.at(-1)?.metadata?.deletedMessage, false);
});
