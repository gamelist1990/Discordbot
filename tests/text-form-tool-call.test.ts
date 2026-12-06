import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTextFormToolCall } from '../src/core/ai/TextFormToolCall.ts';

const tools = ['search_manga', 'web_search'];

test('converts a fenced { tool_name, params } block from the model text', () => {
    const text = 'search_manga を使って探してみるね\n```json\n'
        + '{"tool_name":"search_manga","params":{"query":"転生 武術","tags":["Reincarnation","Martial Arts"],"limit":5}}'
        + '\n```';
    const call = extractTextFormToolCall(text, tools);
    assert.ok(call);
    assert.equal(call.name, 'search_manga');
    assert.deepEqual(call.params, {
        query: '転生 武術', tags: ['Reincarnation', 'Martial Arts'], limit: 5,
    });
    assert.equal(call.raw.includes('```'), true);
    assert.equal(call.remainingText, 'search_manga を使って探してみるね');
});

test('converts a bare JSON object when it is the only JSON object', () => {
    const text = 'やってみる\n{"tool_name":"web_search","params":{"query":"テスト"}}';
    const call = extractTextFormToolCall(text, tools);
    assert.ok(call);
    assert.equal(call.name, 'web_search');
    assert.equal(call.remainingText, 'やってみる');
});

test('leaves unknown tools alone', () => {
    assert.equal(extractTextFormToolCall('{"tool_name":"search_anime","params":{}}', tools), null);
});

test('leaves ambiguous multi-object text alone', () => {
    const text = '{"tool_name":"web_search","params":{"query":"a"}} と '
        + '{"tool_name":"search_manga","params":{"query":"b"}}';
    assert.equal(extractTextFormToolCall(text, tools), null);
    const fenced = '```json\n{"tool_name":"web_search","params":{"query":"a"}}\n```\n'
        + '```json\n{"tool_name":"search_manga","params":{"query":"b"}}\n```';
    assert.equal(extractTextFormToolCall(fenced, tools), null);
});

test('leaves extra keys and malformed shapes alone', () => {
    assert.equal(extractTextFormToolCall('{"tool_name":"web_search","params":{},"note":"x"}', tools), null);
    assert.equal(extractTextFormToolCall('{"tool_name":"web_search"}', tools), null);
    assert.equal(extractTextFormToolCall('{"tool_name":"web_search","params":"query"}', tools), null);
    assert.equal(extractTextFormToolCall('{"tool_name":"web_search","params":[]}', tools), null);
    assert.equal(extractTextFormToolCall('{"tool_name": 1, "params": {}}', tools), null);
    assert.equal(extractTextFormToolCall('```json\nnot json\n```', tools), null);
    assert.equal(extractTextFormToolCall('普通の回答だけ', tools), null);
});

test('does nothing when no tool is registered for the request', () => {
    assert.equal(extractTextFormToolCall('{"tool_name":"web_search","params":{}}', []), null);
});
