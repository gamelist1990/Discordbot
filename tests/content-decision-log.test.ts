import test from 'node:test';
import assert from 'node:assert/strict';
import { Colors } from 'discord.js';
import { AntiCheatManager } from '../src/core/anticheat/AntiCheatManager.ts';

(globalThis as any)._cacheCleanupInterval?.unref?.();
const message: any = { guild: { id: 'guild' }, channelId: 'channel', id: 'post', url: 'https://discord.com/channels/guild/channel/post',
    member: { displayName: '表示名' }, author: { username: 'username', id: 'user' }, content: 'hello || @everyone', attachments: new Map([['1', { name: 'picture.png' }]]) };
async function log(result: any, error?: string, post = message) {
    let payload: any;
    const manager: any = Object.create(AntiCheatManager.prototype);
    manager.fetchLogChannel = async () => ({ send: async (value: any) => { payload = value; } });
    await manager.sendAiDecisionLog(post, 'log', result, 1234, error);
    return { payload, embed: payload.embeds[0].toJSON() };
}

test('decision log shows author, protected preview, matched scores first, batch model and points reason', async () => {
    const { payload, embed } = await log({ scoreDelta: 4, reasons: ['harassment'], metadata: {
        model: 'bolt', thresholds: { text: 0.8, textSuggestive: 0.7 },
        analyses: [{ source: 'text', cache: 'miss', matchedCategories: ['harassment'], scores: {
            suggestive: 0, explicit: 0, harassment: 1, hate: 0, threat: 0, violence: 0, pointsReason: '明確な暴言', explanation: '暴言を検知',
        } }], requests: [{ batchSize: 2, batchIndex: 1, inputTokens: 128, outputTokens: 40, totalTokens: 168 }],
    } });
    const field = (name: string) => embed.fields.find((item: any) => item.name === name)?.value;
    assert.equal(embed.title, '🚨 AI判定：検知あり');
    assert.equal(embed.color, Colors.Red);
    assert.match(field('投稿者'), /表示名 \(@username\)\nID: user/);
    const preview = field('本文プレビュー');
    assert.equal((preview.match(/\|\|/g) || []).length, 2);
    assert.ok(!preview.includes('@everyone'));
    assert.match(preview, /📎 画像1点/);
    assert.equal(field('モデル'), 'bolt（一括判定 2件）');
    assert.equal(field('加点'), '4 点\n明確な暴言');
    assert.equal(field('リクエスト数'), '1 回');
    assert.equal(field('加点 / リクエスト数'), undefined);
    const scores = field('カテゴリ別スコア / しきい値');
    assert.match(scores, /^text:\n🚨 暴言・嫌がらせ \*\*1.00\*\* \/ 0.80\n/);
    assert.match(scores, / · /);
    assert.ok(scores.length <= 1024);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(payload.files[0].name, 'ai-decision-post.json');
    const details = JSON.parse(payload.files[0].attachment.toString());
    assert.equal(details.appliedPoints, 4);
    assert.equal(details.requests[0].batchSize, 2);
});

test('decision log outcome titles cover failure, stopped, partial, safe and no target', async () => {
    const cases = [
        [{ analyses: [{}] }, [], undefined, '✅ AI判定：検知なし', Colors.Blue],
        [{}, [], undefined, 'ℹ️ AI判定：判定対象なし', Colors.Blue],
        [{ errors: ['incomplete'], analyses: [{}] }, ['hit'], undefined, '⚠️ AI判定：一部の判定が未完了', Colors.Orange],
        [{ stoppedBecauseDeleted: true }, [], undefined, '🗑️ AI判定：投稿削除により中止', Colors.Grey],
        [{}, [], 'HTTP error', '⚠️ AI判定：判定失敗', Colors.Orange],
    ] as const;
    for (const [metadata, reasons, error, title, color] of cases) {
        const { embed } = await log({ scoreDelta: 0, reasons, metadata }, error, { ...message, content: '', attachments: new Map(), member: null });
        assert.equal(embed.title, title);
        assert.equal(embed.color, color);
        assert.equal(embed.fields.find((field: any) => field.name === '本文プレビュー').value, '（テキストなし）');
        assert.ok(embed.fields.some((field: any) => field.name === '加点 / リクエスト数'));
        assert.ok(!embed.fields.some((field: any) => field.name === '加点'));
        if ('errors' in metadata) assert.equal(embed.fields.find((field: any) => field.name === '判定').value, '検知あり');
    }
});
