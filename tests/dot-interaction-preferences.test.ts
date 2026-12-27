import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DotInteractionOptOutStore, parseDotInteractionPreference } from '../src/core/ai/DotInteractionPreferences.ts';

test('direct mention opt-out wording and explicit re-enable are recognized', () => {
    assert.equal(parseDotInteractionPreference('<@123456789012345678> もう関わらないで'), 'opt-out');
    assert.equal(parseDotInteractionPreference('<@!123456789012345678> 勝手に反応するな'), 'opt-out');
    assert.equal(parseDotInteractionPreference('<@123456789012345678> 返信しないで'), 'opt-out');
    assert.equal(parseDotInteractionPreference('<@123456789012345678> 勝手に反応するのだけはやめてほしい'), 'opt-out');
    assert.equal(parseDotInteractionPreference('淫夢語録ってなに？'), null);
    assert.equal(parseDotInteractionPreference('<@123456789012345678> 反応制限を解除して'), 'opt-in');
    assert.equal(parseDotInteractionPreference('<@123456789012345678> また反応して'), 'opt-in');
});
test('member preference survives reload, only in the same guild and user', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dot-optout-'));
    try {
        const path = join(dir, 'prefs.json');
        const first = new DotInteractionOptOutStore(path);
        assert.equal(first.set('123', '888', true), true);
        assert.equal(first.set('123', '888', true), false);
        assert.equal(new DotInteractionOptOutStore(path).has('123', '888'), true);
        assert.equal(first.has('123', '999'), false);
        assert.equal(first.has('456', '888'), false);
        assert.equal(first.set('123', '888', false), true);
        assert.equal(new DotInteractionOptOutStore(path).has('123', '888'), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
