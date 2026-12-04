import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatGPTClient } from '../src/core/ai/ChatGPTClient.ts';
import { StaffAIStreamState } from '../src/commands/staff/subcommands/StaffAIStreamState.ts';
import { completeStaffDrawingTool } from '../src/commands/staff/subcommands/ai-tools/drawing.ts';

const narration = 'PRIVATE narration about the next action.\n';
const xml = '<tool_call>\n<function=get_time>\n<parameter=timezone>Asia/Tokyo</parameter>\n</function>\n</tool_call>';
const call = {type: 'function_call', id: 'fc_time', call_id: 'call_time', name: 'get_time', arguments: '{}'};

function clientFor(create: (payload: any) => AsyncGenerator<any>) {
    const client = new ChatGPTClient({apiEndpoint: 'http://127.0.0.1:1', apiKey: 'test', defaultModel: 'test'});
    const internal = client as any;
    internal.resolveAuthCandidates = () => [{apiEndpoint: 'test', apiKey: 'test'}];
    internal.resolveModelCandidates = async () => ['test'];
    internal.createClient = () => ({responses: {create}, chat: {completions: {create}}});
    return client;
}

test('Staff Responses suppress the whole XML/structured tool turn before every live snapshot', async () => {
    for (const mode of ['xml', 'structured', 'both']) {
        for (const source of ['delta', 'done', 'completed']) {
            for (const width of [1, 7]) {
                const state = new StaffAIStreamState(false, true);
                let requests = 0, executions = 0;
                const client = clientFor(async function* () {
                    if (++requests > 1) {
                        yield {type: 'response.output_text.delta', output_index: 0, delta: '通常の最終回答です。'};
                        yield {type: 'response.completed', response: {id: 'resp_final', output: []}};
                        return;
                    }
                    const text = narration + (mode === 'structured' ? '' : xml);
                    const message = {type: 'message', id: 'msg_tool', role: 'assistant', content: [{type: 'output_text', text}]};
                    const output = mode === 'xml' ? [message] : [message, call];
                    if (source === 'delta') {
                        for (let index = 0; index < text.length; index += width) {
                            yield {type: 'response.output_text.delta', output_index: 0, item_id: 'msg_tool', delta: text.slice(index, index + width)};
                            assert.equal(state.content, '', `${mode}/${source}/${width}: text released before turn completion`);
                        }
                    } else if (source === 'done') {
                        yield {type: 'response.output_text.done', output_index: 0, item_id: 'msg_tool', text};
                        assert.equal(state.content, '');
                    }
                    yield {type: 'response.completed', response: {id: 'resp_tool', output,
                        usage: {input_tokens: 10, output_tokens: 20, total_tokens: 30}}};
                });
                client.registerTool({type: 'function', function: {name: 'get_time', parameters: {type: 'object'}}}, async () => {
                    executions++;
                    assert.equal(state.content, '');
                    return '12:00';
                });
                await client.streamResponse([{role: 'user', content: '確認して'}], delta => {
                    state.consumeResponse(delta);
                    assert.doesNotMatch(JSON.stringify(state.renderDiscord()), /PRIVATE|tool_call|parameter=/);
                }, {model: 'test', suppressToolTurnText: true,
                    onToolCallDelta: delta => { state.recordToolCall(delta); }, onToolStep: step => state.recordToolStep(step)});
                assert.equal(state.content, mode === 'xml' ? '' : '通常の最終回答です。');
                assert.equal(executions, mode === 'xml' ? 0 : 1, 'XML is never executed as a tool');
                assert.doesNotMatch(JSON.stringify(state.renderDiscord(true)), /PRIVATE|tool_call|parameter=/);
                assert.equal(state.usageMetrics().input, 10);
            }
        }
    }
});

test('normal Staff answers retain their exact text; callers without the option still stream immediately', async () => {
    for (const suppressToolTurnText of [true, false]) {
        let text = '';
        const client = clientFor(async function* () {
            yield {type: 'response.output_text.delta', output_index: 0, delta: 'こんにちは。'};
            assert.equal(text, suppressToolTurnText ? '' : 'こんにちは。');
            yield {type: 'response.output_text.delta', output_index: 0, delta: '\n普通の回答です。'};
            yield {type: 'response.completed', response: {id: 'resp_normal', output: []}};
        });
        await client.streamResponse([{role: 'user', content: 'こんにちは'}], delta => {
            if (delta.type === 'text') text += delta.text;
        }, {suppressToolTurnText});
        assert.equal(text, 'こんにちは。\n普通の回答です。');
    }
});

test('forced drawing still completes with only the verified posted-image reply', async () => {
    let requests = 0, executions = 0, text = '';
    const posted = 'IMAGE_POSTED: ' + JSON.stringify({filename: 'cat.png', url: 'https://cdn.discordapp.com/cat.png', render: 1});
    const client = clientFor(async function* (payload) {
        requests++;
        assert.deepEqual(payload.tool_choice, {type: 'function', name: 'draw_image'});
        yield {type: 'response.output_text.delta', output_index: 0, delta: narration};
        yield {type: 'response.completed', response: {id: 'resp_draw', output: [{...call, name: 'draw_image'}]}};
    });
    client.registerTool({type: 'function', function: {name: 'draw_image', parameters: {type: 'object'}}}, async () => {
        executions++;
        return posted;
    });
    await client.streamResponse([{role: 'user', content: '猫描いて'}], delta => {
        if (delta.type === 'text') text += delta.text;
    }, {suppressToolTurnText: true, forceToolSequence: ['draw_image'], completeAfterTools: completeStaffDrawingTool});
    assert.equal(text, completeStaffDrawingTool([{name: 'draw_image', output: posted}]));
    assert.equal(requests, 1);
    assert.equal(executions, 1);
    assert.doesNotMatch(text, /PRIVATE/);
});

test('Staff Chat Completions retry path suppresses tool-turn text too', async () => {
    for (const structured of [false, true]) {
        let requests = 0, text = '';
        const client = clientFor(async function* () {
            requests++;
            if (requests > 1) {
                yield {choices: [{index: 0, delta: {content: '通常の回答'}, finish_reason: 'stop'}]};
                return;
            }
            for (const content of [narration, ...(structured ? [] : [xml])]) {
                yield {choices: [{index: 0, delta: {content}, finish_reason: null}]};
                assert.equal(text, '');
            }
            if (structured) yield {choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'call_time',
                type: 'function', function: {name: 'get_time', arguments: '{}'}}]}, finish_reason: 'tool_calls'}]};
        });
        client.registerTool({type: 'function', function: {name: 'get_time', parameters: {type: 'object'}}}, async () => '12:00');
        await client.streamMessage([{role: 'user', content: '確認して'}], chunk => {
            text += chunk.choices[0]?.delta?.content ?? '';
            assert.doesNotMatch(text, /PRIVATE|tool_call/);
        }, {suppressToolTurnText: true});
        assert.equal(text, structured ? '通常の回答' : '');
    }
});
