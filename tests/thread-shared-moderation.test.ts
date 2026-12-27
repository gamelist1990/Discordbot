import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { AntiCheatManager } from '../src/core/anticheat/AntiCheatManager.ts';
import { DEFAULT_ANTICHEAT_SETTINGS } from '../src/core/anticheat/types.ts';
import { CacheManager } from '../src/utils/CacheManager.ts';

(globalThis as any)._cacheCleanupInterval?.unref?.();

function setup(enabled: string[], overrides: Record<string, any> = {}) {
    const manager = new AntiCheatManager();
    const settings = structuredClone(DEFAULT_ANTICHEAT_SETTINGS);
    settings.enabled = true;
    for (const [name, config] of Object.entries(settings.detectors)) {
        config.enabled = enabled.includes(name);
    }
    for (const [name, config] of Object.entries(overrides)) {
        Object.assign(settings.detectors[name].config!, config);
    }
    const deleted: string[] = [];
    manager.getSettings = async () => settings;
    manager.setSettings = async () => {};
    (manager as any).deleteRecentMessages = async () => 0;
    (manager as any).sendDetectionSummary = async () => {};
    const build = (id: string, content: string, channelId: string, isThread: boolean, user = 'author'): any => ({
        id, content, channelId, createdTimestamp: Date.now(), editedTimestamp: null, partial: false,
        attachments: new Collection(), embeds: [],
        guild: { id: 'guild', channels: { cache: new Map() }, members: { me: null } },
        author: { id: user, bot: false }, member: null,
        channel: { id: channelId, parentId: isThread ? 'parent-channel' : null, isThread: () => isThread },
        mentions: { roles: new Collection(), users: new Collection() },
        delete: async () => { deleted.push(id); }
    });
    return { manager, settings, deleted, build };
}

test('normal channel and thread use identical textSpam rapid-message limits', async t => {
    CacheManager.clear(); t.after(() => CacheManager.clear());
    const { manager, build, deleted, settings } =
        setup(['textSpam'], { textSpam: { rapidMessageCount: 3, duplicateThreshold: 4, windowSeconds: 5 } });
    // Production may opt into deletion; the built-in default only awards points.
    settings.detectors.textSpam.deleteMessage = true;
    for (const [channelId, isThread, user] of [
        ['general', false, 'regular-user'], ['thread-id', true, 'thread-user']
    ] as const) {
        for (let i = 0; i < 3; i++) {
            await manager.onMessage(build(user + '-' + i, 'unique text ' + user + i, channelId, isThread, user));
        }
        assert.equal(deleted.includes(user + '-2'), true, user);
        assert.equal(deleted.includes(user + '-1'), false, user);
    }
    assert.equal(settings.recentLogs.filter(log => log.detector === 'textSpam').length, 2);
    assert.equal('threadFlood' in settings.detectors, false);
});

test('thread messages use existing mentionSpam and crossChannelSpam without thread-only rules', async t => {
    CacheManager.clear(); t.after(() => CacheManager.clear());
    const { manager, build, deleted, settings } =
        setup(['mentionSpam', 'crossChannelSpam'], {
            mentionSpam: { roleMentionThreshold: 2, windowSeconds: 30 },
            crossChannelSpam: { minChannels: 2, duplicateThreshold: 2, rapidMessageCount: 9 }
        });
    await manager.onMessage(build('role-1', '<@&1340390193521229975>', 'thread-1', true, 'mentions-user'));
    await manager.onMessage(build('role-2', '<@&1340390193521229975>', 'thread-1', true, 'mentions-user'));
    assert.ok(deleted.includes('role-2'));
    assert.ok(settings.recentLogs.some(log => log.detector === 'mentionSpam'));
    await manager.onMessage(build('copy-1', 'same shared spam text', 'general', false, 'cross-user'));
    await manager.onMessage(build('copy-2', 'same shared spam text', 'thread-2', true, 'cross-user'));
    assert.ok(deleted.includes('copy-2'));
    assert.ok(settings.recentLogs.some(log => log.detector === 'crossChannelSpam'));
});

test('parent channel exclusions also apply to thread messages via shared pipeline', async t => {
    CacheManager.clear(); t.after(() => CacheManager.clear());
    const { manager, build, settings, deleted } =
        setup(['textSpam'], { textSpam: { rapidMessageCount: 2 } });
    settings.excludedChannels = ['parent-channel'];
    await manager.onMessage(build('ex-1', 'first unique message', 'thread-ex', true));
    await manager.onMessage(build('ex-2', 'second unique message', 'thread-ex', true));
    assert.deepEqual(deleted, []);
    assert.equal(settings.recentLogs.length, 0);
});

test('migration strips retired threadFlood options from persisted settings', () => {
    const manager = new AntiCheatManager();
    const old = structuredClone(DEFAULT_ANTICHEAT_SETTINGS) as any;
    old.detectors.threadFlood = { enabled: true, score: 1, deleteMessage: true, config: {} };
    const migrated = manager.mergeSettings(old, {});
    assert.equal(Object.hasOwn(migrated.detectors, 'threadFlood'), false);
    assert.equal(Object.hasOwn(migrated.detectors, 'threadCreationSpam'), true);
    assert.equal(Object.hasOwn(migrated.detectors, 'textSpam'), true);
});
