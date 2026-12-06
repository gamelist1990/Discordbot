import test from 'node:test';
import assert from 'node:assert/strict';
import { antiCheatManager } from '../src/core/anticheat/AntiCheatManager.ts';
import { DEFAULT_ANTICHEAT_SETTINGS } from '../src/core/anticheat/types.ts';

test('dotStatusChannelId has the same per-guild default and survives normalization', () => {
    assert.equal(DEFAULT_ANTICHEAT_SETTINGS.dotStatusChannelId, null);

    const merged = antiCheatManager.mergeSettings({}, { dotStatusChannelId: '123456789012345678' });
    assert.equal(merged.dotStatusChannelId, '123456789012345678');

    // 保存済み設定を読み直す正規化を通しても落ちない（AI判定ログと同じ保存形式）。
    const reloaded = antiCheatManager.mergeSettings(merged, {});
    assert.equal(reloaded.dotStatusChannelId, '123456789012345678');

    const cleared = antiCheatManager.mergeSettings(reloaded, { dotStatusChannelId: null });
    assert.equal(cleared.dotStatusChannelId, null);
});
