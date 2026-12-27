import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNonsenseSpam, NonsenseSpamDetector } from '../src/core/anticheat/detectors/NonsenseSpamDetector.ts';

const detector = new NonsenseSpamDetector();
const base = { enabled: true, score: 0, deleteMessage: true, notifyChannel: false, config: {} };
const ctx = { guildId: 'g', channelId: 'c', userId: 'u', settings: { detectors: { nonsenseSpam: base } } } as any;
const detect = (content: string) => detector.detect({ id: 'm', content } as any, ctx);

test('single-message POS label flood from screenshot is removed without trust penalty', async () => {
    const content = '[感動詞]‼笑[名詞][助詞][名詞][副詞][動詞][助動詞][助詞][名詞][助詞][名詞][助詞][形容動詞][助詞][助詞][名詞][動詞][助詞][副詞]笑';
    assert.equal(analyzeNonsenseSpam(content).kind, 'pos-label-flood');
    const result = await detect(content);
    assert.equal(result.scoreDelta, 0);
    assert.equal(result.deleteMessage, true);
    assert.equal(result.reasons.length, 1);
});

test('one long random-string post with a few role mentions is caught', async () => {
    const mention = '<@&1340390193521229975>';
    const content = 'apiamgipqag' + mention + 'pobmi0habah a^gmaipgna0ignaio'.repeat(4)
        + mention + 'aelkgnaiognaoivaovaoknhopua' + 'gnaio'.repeat(12)
        + mention + 'ponbmaionbau0ghaiomvakopvnaionba';
    assert.equal(analyzeNonsenseSpam(content).kind, 'latin-noise');
    const result = await detect(content);
    assert.equal(result.scoreDelta, 0);
    assert.equal(result.deleteMessage, true);
    assert.equal(result.reasons.length, 1);
});

test('long nonsense without mentions also works at more conservative threshold', async () => {
    const content = ('naognaoiauoqabpdnaopauagbcoiaueo'.repeat(5) + ' ' + 'agnaionaopfpgnaoaohauognoauqbg'.repeat(5));
    assert.equal(analyzeNonsenseSpam(content).kind, 'latin-noise');
    assert.equal((await detect(content)).deleteMessage, true);
});

test('normal prose, casual role mention and short jokes are not flagged', async () => {
    const samples = [
        '今日はみんなでVCする？おつかれ！',
        'I have been looking at this issue all day, and I think we should avoid introducing false positives. '.repeat(4),
        'apimgna<@&1340390193521229975>笑った',
        '授業の品詞一覧：[名詞][動詞][助詞][形容詞]',
        '<@&1340390193521229975> 今夜VC参加できる人いる？'
    ];
    for (const content of samples) {
        const result = await detect(content);
        assert.deepEqual(result.reasons, [], content);
        assert.equal(result.deleteMessage, undefined);
    }
});

test('fenced/inline code and URLs are exempt, even if they contain long machine strings', async () => {
    const long = 'abcefg12345678901234567890'.repeat(10);
    const codeFence = String.fromCharCode(96).repeat(3);
    const codeTick = String.fromCharCode(96);
    for (const content of [
        codeFence + 'ts\n' + long + '\n' + long + '\n' + codeFence + ' <@&1340390193521229975>',
        'https://example.com/' + long + ' <@&1340390193521229975>',
        codeTick + long + codeTick + ' ' + codeTick + long + codeTick + ' <@&1340390193521229975>'
    ]) {
        const result = await detect(content);
        assert.deepEqual(result.reasons, [], content.slice(0, 50));
    }
});

test('screenshot regression: random Latin runs split by repeated Japanese filler are detected', async () => {
    const run = 'apobmakelaombaonbajiobnajibnaijbaijbnaojin';
    const content = [run.repeat(2), 'あなるせっくす', run.repeat(2), 'あなるせっくす',
        run.repeat(2), 'あなるせっくす', run.repeat(2)].join(' ');
    assert.ok((content.match(/[ぁ-ゖ]/g) || []).length > 8);
    assert.equal(analyzeNonsenseSpam(content).kind, 'latin-noise');
    const result = await detect(content);
    assert.equal(result.deleteMessage, true);
    assert.equal(result.scoreDelta, 0);
});

test('different Japanese prose fragments are not mistaken for repeated filler', async () => {
    const run = 'apobmakelaombaonbajiobnajibnaijbaijbnaojin';
    const content = [run.repeat(2), '日本語の自然な文章を記述しています',
        run.repeat(2), '説明のために識別文字列を挿入しました',
        run.repeat(2), 'これらの断片は別々の意味を持っています', run.repeat(2)].join(' ');
    assert.equal(analyzeNonsenseSpam(content).kind, null);
    assert.equal((await detect(content)).deleteMessage, undefined);
});

test('repeating Japanese phrases without long random Roman runs is not classified as spam', async () => {
    const content = ('今日はよろしくお願いします。'.repeat(8) + 'これは自然な会話の例です。'.repeat(5));
    assert.equal(analyzeNonsenseSpam(content).kind, null);
});

test('respects configured score and delete opt-out', async () => {
    const result = await detector.detect({ id: 'm', content: '[名詞]'.repeat(18) } as any, {
        ...ctx, settings: { detectors: { nonsenseSpam: { ...base, score: 3, deleteMessage: false } } }
    } as any);
    assert.equal(result.scoreDelta, 3);
    assert.equal(result.deleteMessage, false);
});
