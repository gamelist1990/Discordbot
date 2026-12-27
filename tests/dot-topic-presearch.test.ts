import test from 'node:test';
import assert from 'node:assert/strict';
import {dotSearchHasUsableResults, dotTopicSearchSupportsReferent, planDotTopicPresearch, type DotTopicLine} from '../src/core/ai/DotTopicPresearch.ts';

const t = 1700000000000;
const lines = (...contents: string[]): DotTopicLine[] => contents.map((content,i)=>({
    authorId: String(i+1), content, isBot: false, timestamp: t - (contents.length-i)*20000,
}));

test('Star Rail jargon invokes pre-search using actual earlier human conversation', () => {
    const context = lines('スタレの今のガチャヤバい', 'キャストリスの星5引いたけど餅武器どうなん？', '星1でもそこ打てるなら確かにインフレやな');
    const plan = planDotTopicPresearch('星1でもそこ打てるなら確かにインフレやな', context, t);
    assert.equal(plan.kind, 'search');
    if (plan.kind === 'search') {
        assert.match(plan.query, /崩壊スターレイル/);
        assert.match(plan.query, /キャストリス/);
        assert.match(plan.query, /星1/);
        assert.match(plan.query, /インフレ/);
    }
});
test('a named game without a specific referent is still ambiguous', () => {
    const context=lines('スタレのガチャヤバい', '星5引いたけど餅武器どうなん？', '星1でもそこ打てるなら確かにインフレやな');
    const plan=planDotTopicPresearch('星1でもそこ打てるなら確かにインフレやな', context, t);
    assert.deepEqual(plan, {kind:'ambiguous', reason:'missing-referent'});
});
test('without named title, jargon does not license a game mechanics claim', () => {
    const plan = planDotTopicPresearch('星1でもそこ打てるなら確かにインフレやな', lines('そこまじ強い', '星1でもそこ打てるなら確かにインフレやな'), t);
    assert.deepEqual(plan, {kind:'ambiguous', reason:'no-game-title'});
});
test('old or bot-only game titles do not contaminate new human conversation', () => {
    const old = [{authorId:'user',content:'スタレ',isBot:false,timestamp:t-50*60_000},
        {authorId:'human',content:'星1でもそこ打てるなら確かにインフレやな',isBot:false,timestamp:t-100}];
    assert.equal(planDotTopicPresearch('星1でもそこ打てるなら確かにインフレやな', old, t).kind,'ambiguous');
    const bot = [{authorId:'dot',content:'スタレ',isBot:true,timestamp:t-500},
        {authorId:'human',content:'星1でもそこ打てるなら確かにインフレやな',isBot:false,timestamp:t-100}];
    assert.equal(planDotTopicPresearch('星1でもそこ打てるなら確かにインフレやな', bot, t).kind,'ambiguous');
});
test('unrelated ordinary banter does not trigger search', () => {
    assert.deepEqual(planDotTopicPresearch('おはようございます', lines('昨日スタレやった', 'おはようございます'),t), {kind:'none'});
});
test('nearest human-mentioned title is selected rather than older game', () => {
    const ctx=lines('原神のガチャ', 'ブルアカのボスとスコアの話', '完凸で火力が強い');
    const plan=planDotTopicPresearch('完凸で火力が強い',ctx,t);
    assert.equal(plan.kind,'search');
    if (plan.kind==='search') assert.equal(plan.game,'ブルーアーカイブ');
});
test('failed search formats do not count as evidence',()=>{
    assert.equal(dotSearchHasUsableResults('SEARCH_ERROR: timeout'),false);
    assert.equal(dotSearchHasUsableResults('SEARCH_EMPTY: no matches'),false);
    assert.equal(dotSearchHasUsableResults('SEARCH_UNAVAILABLE: failed'),false);
    assert.equal(dotSearchHasUsableResults(''),false);
    assert.equal(dotSearchHasUsableResults('## 1 [ゲーム公式](https://example.org/source) 公式情報'),true);
    assert.equal(dotTopicSearchSupportsReferent('# Web検索: キャストリス\n## 1. [一般論](https://example.org/abc) インフレが激しい', 'キャストリス'), false);
    assert.equal(dotTopicSearchSupportsReferent('# Web検索: キャストリス\n## 1. [キャストリス評価](https://example.org/abc) キャストリスの性能', 'キャストリス'), true);
});
