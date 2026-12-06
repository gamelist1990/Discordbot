import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaSearchToolIntent } from '../src/commands/staff/subcommands/StaffAIResearch.ts';

test('explicit manga title-finding requests route to search_manga', () => {
  for (const v of [
    '武術転生の漫画を探して',
    '転生系漫画のおすすめ教えて',
    '転生系の漫画、色々調べてみて',
    '面白いマンガない？',
    '異世界転生の漫画が読みたい',
    'おすすめの漫画ある？',
    'バトル系の漫画を検索して',
  ]) {
    assert.equal(mediaSearchToolIntent(v), 'search_manga', v);
  }
});

test('explicit anime title-finding requests route to search_anime', () => {
  for (const v of [
    '今期アニメのおすすめ教えて',
    '転生系アニメ探して',
    '面白いアニメない？',
  ]) {
    assert.equal(mediaSearchToolIntent(v), 'search_anime', v);
  }
});

test('chat, drawing, news and capability questions do not route', () => {
  for (const v of [
    '漫画描いて',
    '漫画喫茶行きたい',
    '漫画検索できる？',
    '最新のアニメニュース教えて',
    'アニメの話しよう',
    '漫画みたいな展開だったね',
    '転生系漫画',
    'こんにちは',
    '最近のAIニュースをまとめて',
  ]) {
    assert.equal(mediaSearchToolIntent(v), null, v);
  }
});
