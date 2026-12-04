import test from 'node:test';
import assert from 'node:assert/strict';
import { protectStaffAnswerFromHistoryLeak, isStaffReasoningDump, stripStaffReasoningSection, recoverStaffFinalAnswer } from '../src/commands/staff/subcommands/StaffAIAnswerIntegrity.ts';

test('never claim a new image for pasted channel attachment metadata', () => {
    const screenshot = '🎨 cat.png（1回目の描画）\n[添付: 画像: cat.png]\n[この投稿の返信先: PEXserver / ID 1569956975750684762] お、猫描いたよ！';
    const result=protectStaffAnswerFromHistoryLeak(screenshot,false);
    assert.match(result,/新しい画像の生成・添付は確認できていません/);
    assert.doesNotMatch(result,/\[添付:|🎨 cat\.png|お、猫描いたよ/);
});

test('keep real verified drawing output and links intact', () => {
    const verified='🎨 cat.png（1回の描画で完了）\n🔗 画像URL: https://cdn.discordapp.com/attachments/example/cat.png';
    assert.equal(protectStaffAnswerFromHistoryLeak(verified,true),verified);
    assert.equal(protectStaffAnswerFromHistoryLeak(verified,false),verified);
});

test('remove leaked Discord provenance markers but retain other answers', () => {
    const input='この質問について回答します。\n[添付: 画像: example.png]\n[この投稿の返信先: PEXserver / ID 1569956975750684762] 引用された古い投稿\n結論は以上です。';
    const result=protectStaffAnswerFromHistoryLeak(input,false);
    assert.ok(result.startsWith('この質問について回答します。'));
    assert.ok(result.includes('結論は以上です。'));
    assert.doesNotMatch(result,/\[(?:添付:|この投稿の返信先:)/);
});

test('ordinary text and file names mentioned as facts are not discarded', () => {
    const normal='cat.pngという画像の保存形式について説明します。';
    assert.equal(protectStaffAnswerFromHistoryLeak(normal,false),normal);
});

test('reasoning-headed and empty final turns recover exactly once with thinking disabled', async () => {
    for (const initial of ['', '思考過程：\nPRIVATE narration', ' \n思考過程: PRIVATE narration']) {
        let retries = 0;
        const result = await recoverStaffFinalAnswer(initial, async options => {
            retries++;
            assert.deepEqual(options, {maxTokens: 1024, reasoningEffort: 'none', chatTemplateKwargs: {enable_thinking: false}});
            return '日本語の最終回答です。';
        });
        assert.equal(retries, 1);
        assert.equal(result, '日本語の最終回答です。');
    }
});

test('a repeated reasoning dump retains only an explicitly labelled final answer or fails closed', async () => {
    for (const [retry, expected] of [
        ['思考過程：\nPRIVATE narration\n最終回答：安全な回答です。', '安全な回答です。'],
        ['思考過程: PRIVATE narration\n## Final Answer\nSafe answer.', 'Safe answer.'],
        ['思考過程：PRIVATE narration without a final answer', ''],
    ]) {
        let retries = 0;
        assert.equal(await recoverStaffFinalAnswer('思考過程：PRIVATE first attempt', async () => {
            retries++;
            return retry;
        }), expected);
        assert.equal(retries, 1);
    }
});

test('normal answers, quoted reasoning headers and verified drawing replies do not retry', async () => {
    for (const answer of ['通常の回答です。', '「思考過程：」という見出しについて説明します。',
        '🎨 cat.png（1回の描画で完了）\n🔗 画像URL: https://cdn.discordapp.com/cat.png']) {
        assert.equal(isStaffReasoningDump(answer), false);
        assert.equal(stripStaffReasoningSection(answer), answer);
        assert.equal(await recoverStaffFinalAnswer(answer, async () => { assert.fail('unexpected recovery'); }), answer);
    }
});
