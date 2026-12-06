import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenAIChatCompletionMessage, OpenAITool, ToolHandler } from '../src/types/openai.ts';
import type { ResponseApiStreamDelta } from '../src/core/ai/ChatGPTClient.ts';
import type { GenerateTextOptions } from '../src/core/ai/OpenAIChatManager.ts';
import { OpenAIChatManager } from '../src/core/ai/OpenAIChatManager.ts';
import { dotStatusStats } from '../src/core/status/DotStatusStats.ts';
import {
    spawnSubagent, resetSubagentRuntimeForTests, activeSubagentCount, clampToolTurns, clampTimeoutMs,
    resolveProfileTools, buildSubagentSystemPrompt, isSubagentProfile,
    SUBAGENT_PROFILES, SUBAGENT_DEFAULT_TOOL_TURNS, SUBAGENT_MAX_TOOL_TURNS,
} from '../src/core/agents/SubagentRunner.ts';

type Behavior = (
    messages: OpenAIChatCompletionMessage[],
    emit: (delta: ResponseApiStreamDelta) => void,
    options: GenerateTextOptions | undefined,
) => Promise<void>;

class FakeManager {
    tools: string[] = [];
    handlers = new Map<string, ToolHandler>();
    context: unknown;
    lastOptions: GenerateTextOptions | undefined;
    lastMessages: OpenAIChatCompletionMessage[] = [];
    constructor(private readonly behavior: Behavior) {}
    registerTool(definition: OpenAITool, handler: ToolHandler): void {
        this.tools.push(definition.function.name);
        this.handlers.set(definition.function.name, handler);
    }
    setToolContext(context: unknown): void { this.context = context; }
    async streamResponseText(
        messages: OpenAIChatCompletionMessage[],
        onDelta: (delta: ResponseApiStreamDelta) => void,
        options?: GenerateTextOptions,
    ): Promise<void> {
        this.lastMessages = messages;
        this.lastOptions = options;
        await this.behavior(messages, onDelta, options);
    }
}

function deps(behavior: Behavior) {
    const managers: FakeManager[] = [];
    return {
        managers,
        deps: {
            createManager: () => {
                const manager = new FakeManager(behavior);
                managers.push(manager);
                return manager;
            },
            loadAgentSections: async (guildId?: string | null) => guildId === 'g1'
                ? '<guild-agent-md>\n運用: 丁寧に\n</guild-agent-md>\n\n[利用可能なスキル]\nmanga-recommendation - 漫画提案'
                : '',
        },
    };
}

test('summary passthrough: only final text, thinking ignored, tools are allowlisted', async () => {
    resetSubagentRuntimeForTests();
    const { deps: runtime, managers } = deps(async (_messages, emit, options) => {
        assert.equal(options?.maxToolRounds, SUBAGENT_DEFAULT_TOOL_TURNS);
        assert.equal(options?.suppressToolTurnText, true);
        emit({ type: 'thinking', text: '内部思考は返さない' });
        options?.onToolStep?.({ phase: 'started', name: 'web_search', round: 0, callId: 'call-1' });
        options?.onToolStep?.({ phase: 'started', name: 'web_search', round: 0, callId: 'call-1' });
        options?.onToolStep?.({ phase: 'completed', name: 'web_search', round: 0, callId: 'call-1' });
        emit({ type: 'usage', inputTokens: 10, outputTokens: 4 });
        emit({ type: 'text', text: '要約: 3件確認した。' });
    });
    const result = await spawnSubagent({
        task: 'AniListの傾向を調べる', guildId: 'g1', profile: 'research', context: '日本語で',
    }, runtime);

    assert.equal(result.error, undefined);
    assert.equal(result.summary, '要約: 3件確認した。');
    assert.equal(result.toolCallCount, 1, 'duplicate started events with one callId count once');
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 4 });

    const manager = managers[0];
    assert.deepEqual(manager.tools, [...SUBAGENT_PROFILES.research]);
    assert.ok(!manager.tools.includes('delegate_task'));
    assert.ok(!manager.tools.includes('sandbox_exec'));
    assert.ok(!manager.tools.includes('draw_image'));
    assert.ok(manager.lastMessages[0].content?.toString().includes('AniListの傾向を調べる'));
    assert.ok(manager.lastMessages[0].content?.toString().includes('委任することはできません'));
    assert.ok(manager.lastMessages[0].content?.toString().includes('運用: 丁寧に'));
    assert.equal(activeSubagentCount(), 0);
});

test('turn cap stops at the requested round and at the hard cap', async () => {
    resetSubagentRuntimeForTests();
    const loop = async (_m: unknown, emit: (delta: ResponseApiStreamDelta) => void, options: GenerateTextOptions | undefined) => {
        const rounds = options?.maxToolRounds ?? 0;
        for (let i = 0; i < rounds; i++) {
            options?.onToolStep?.({ phase: 'started', name: 'fetch_url', round: i, callId: `c${i}` });
        }
        emit({ type: 'text', text: '完了' });
    };
    const eight = deps(loop);
    const first = await spawnSubagent({ task: 'x', profile: 'research' }, eight.deps);
    assert.equal(first.toolCallCount, SUBAGENT_DEFAULT_TOOL_TURNS);

    const sixteen = deps(loop);
    const capped = await spawnSubagent({ task: 'x', profile: 'research', maxToolTurns: 99 }, sixteen.deps);
    assert.equal(sixteen.managers[0].lastOptions?.maxToolRounds, SUBAGENT_MAX_TOOL_TURNS);
    assert.equal(capped.toolCallCount, SUBAGENT_MAX_TOOL_TURNS);
    assert.equal(clampToolTurns(99), 16);
    assert.equal(clampToolTurns(-5), 1);
    assert.equal(clampToolTurns('bad'), 8);
});

test('timeout becomes a retryable error string and releases the slot', async () => {
    resetSubagentRuntimeForTests();
    const { deps: runtime } = deps(() => new Promise<void>(() => { /* never resolves */ }));
    const started = Date.now();
    const result = await spawnSubagent({ task: 'x', profile: 'research', timeoutMs: 25 }, runtime);
    assert.match(String(result.error), /^SUBAGENT_TIMEOUT:/);
    assert.equal(result.summary, '');
    assert.ok(Date.now() - started < 2_000);
    assert.equal(activeSubagentCount(), 0);
    assert.equal(clampTimeoutMs(0), 180_000);
});

test('global concurrency cap fails fast without queueing', async () => {
    resetSubagentRuntimeForTests();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { deps: runtime } = deps(async (_m, emit) => {
        await gate;
        emit({ type: 'text', text: 'done' });
    });
    const a = spawnSubagent({ task: 'a', profile: 'research' }, runtime);
    const b = spawnSubagent({ task: 'b', profile: 'research' }, runtime);
    const c = spawnSubagent({ task: 'c', profile: 'research' }, runtime);
    assert.equal(activeSubagentCount(), 3);

    const busy = await spawnSubagent({ task: 'd', profile: 'research' }, runtime);
    assert.match(String(busy.error), /^SUBAGENT_BUSY:/);

    release();
    const results = await Promise.all([a, b, c]);
    assert.deepEqual(results.map(row => row.summary), ['done', 'done', 'done']);
    assert.equal(activeSubagentCount(), 0);
});

test('profiles are explicit allowlists and never include delegate_task', () => {
    const research = resolveProfileTools('research').map(entry => entry.definition.function.name);
    assert.deepEqual(research, ['web_search', 'fetch_url', 'search_manga', 'search_anime',
        'search_channel_messages', 'collect_channel_history']);
    const sandbox = resolveProfileTools('sandbox').map(entry => entry.definition.function.name);
    assert.deepEqual(sandbox, [...research, 'sandbox_exec']);
    for (const list of [research, sandbox]) {
        assert.ok(!list.includes('delegate_task'));
        assert.ok(!list.includes('agent_md'));
        assert.ok(!list.includes('load_skill'));
    }
    assert.equal(isSubagentProfile('research'), true);
    assert.equal(isSubagentProfile('staff'), false);
});

test('subagent system prompt is self-contained and denies further delegation', () => {
    const prompt = buildSubagentSystemPrompt({
        task: '過去ログを検索する', profile: 'research', context: 'guild=1',
        agentSections: '<guild-agent-md>note</guild-agent-md>',
    });
    assert.match(prompt, /サブエージェント/);
    assert.match(prompt, /過去ログを検索する/);
    assert.match(prompt, /guild=1/);
    assert.match(prompt, /<guild-agent-md>note<\/guild-agent-md>/);
    assert.match(prompt, /delegate_task は提供されていません/);
});

test('empty task and unknown profile fail without calling a model', async () => {
    resetSubagentRuntimeForTests();
    const { deps: runtime, managers } = deps(async () => undefined);
    assert.match(String((await spawnSubagent({ task: '   ' }, runtime)).error), /^SUBAGENT_ERROR:/);
    assert.match(String((await spawnSubagent({ task: 'x', profile: 'bogus' as any }, runtime)).error), /^SUBAGENT_ERROR:/);
    assert.equal(managers.length, 0);
});

test('real manager loop: subagent tools run, delegate_task is absent, text-only summary returns', async () => {
    resetSubagentRuntimeForTests();
    const originalBegin = dotStatusStats.beginGeneration;
    dotStatusStats.beginGeneration = (() => ({
        finish() {}, notePrefill() {}, noteStreamChunk() {},
    })) as any;
    try {
        const manager = new OpenAIChatManager();
        const internal = manager as any;
        internal.resolveAuthCandidates = () => [{ apiEndpoint: 'test', apiKey: 'test' }];
        internal.resolveModelCandidates = async () => ['test-model'];
        let requests = 0;
        const seenToolSets: string[][] = [];
        internal.streamResponseApiPayload = async (_auth: unknown, payload: any, emit: any) => {
            requests += 1;
            seenToolSets.push(payload.tools.map((tool: any) => tool.name));
            emit({ type: 'thinking', text: '内部思考' });
            if (requests === 1) {
                const call = {
                    id: 'fc_1', type: 'function_call', call_id: 'call_1',
                    name: 'search_channel_messages', arguments: '{"query":"x"}',
                };
                return {
                    responseId: 'r1',
                    functionCalls: [{ callId: call.call_id, name: call.name, arguments: call.arguments }],
                    outputItems: [call],
                };
            }
            emit({ type: 'text', text: '最終要約です。' });
            return { responseId: 'r2', functionCalls: [], outputItems: [] };
        };
        const result = await spawnSubagent({
            task: '履歴を確認する', guildId: 'g1', profile: 'research', toolContext: {},
        }, { createManager: () => manager });

        assert.equal(result.error, undefined);
        assert.equal(result.summary, '最終要約です。');
        assert.equal(result.toolCallCount, 1);
        assert.equal(requests, 2);
        for (const names of seenToolSets) {
            assert.ok(names.includes('web_search'));
            assert.ok(!names.includes('delegate_task'));
            assert.ok(!names.includes('sandbox_exec'));
        }
        assert.equal(activeSubagentCount(), 0);
    } finally {
        dotStatusStats.beginGeneration = originalBegin;
    }
});
