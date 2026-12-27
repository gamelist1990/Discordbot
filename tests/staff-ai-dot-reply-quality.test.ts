import test from 'node:test';
import assert from 'node:assert/strict';
import { AMBIENT_SYSTEM_RULES, constrainAmbientReply, formatDotReplyFocus } from '../src/core/ai/StaffAIDotAmbient.ts';

test('focus keeps latest banter as explicit target', () => {
    const focus = formatDotReplyFocus('ある', 'お前死ね', true);
    assert.match(focus, /今回の返信対象/);
    assert.match(focus, /お前死ね/);
    assert.match(focus, /Botへの返信/);
    assert.match(AMBIENT_SYSTEM_RULES, /淫夢語録/);
});
test('long lecturing is trimmed at a sentence boundary', () => {
    assert.equal(constrainAmbientReply('それは違うわ。すまんかった。ところで深刻な問題を語るけど'), 'それは違うわ。すまんかった。');
    assert.equal(constrainAmbientReply('あ'.repeat(400)), null);
    assert.equal(constrainAmbientReply('<think>推論中</think>わかった。'), 'わかった。');
    assert.equal(constrainAmbientReply('短い返答'), '短い返答');
});
