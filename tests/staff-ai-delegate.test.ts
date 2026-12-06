import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createDelegateTaskHandler, parseDelegateTaskArgs, registerDotDelegateTaskTool, dotDelegateScope,
} from '../src/commands/staff/subcommands/ai-tools/delegate_task.ts';
import type { SpawnSubagentOptions, SubagentResult } from '../src/core/agents/SubagentRunner.ts';
import { isReadOnlyTool } from '../src/core/ai/ToolCallBatch.ts';

test('delegate_task validation and default profile', () => {
    assert.match(String((parseDelegateTaskArgs({}) as { error: string }).error), /task/);
    assert.match(String((parseDelegateTaskArgs({ task: '  ' }) as { error: string }).error), /task/);
    assert.match(String((parseDelegateTaskArgs({ task: 'x', profile: 'other' }) as { error: string }).error), /profile/);
    assert.deepEqual(parseDelegateTaskArgs({ task: '  調べる  ' }), { task: '調べる', profile: 'research' });
    assert.deepEqual(parseDelegateTaskArgs({ task: 'x', profile: 'sandbox', context: ' c ' }),
        { task: 'x', profile: 'sandbox', context: 'c' });
});

test('delegate_task handler passes guild context, default profile and summary', async () => {
    const calls: SpawnSubagentOptions[] = [];
    const handler = createDelegateTaskHandler(async (options) => {
        calls.push(options);
        return { summary: 'サブエージェントの要約', toolCallCount: 2 };
    });
    const context = { guildId: 'g1', channelId: 'c1', guild: { id: 'g1' } };
    const output = await handler({ task: '過去ログを調べる' }, context);
    assert.equal(output, 'サブエージェントの要約');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].profile, 'research');
    assert.equal(calls[0].guildId, 'g1');
    assert.equal(calls[0].channelId, 'c1');
    assert.equal(calls[0].toolContext, context);
});

test('delegate_task handler turns runner failures into tool errors', async () => {
    const errorHandler = createDelegateTaskHandler(async () => ({
        summary: '', toolCallCount: 0, error: 'SUBAGENT_BUSY: full',
    } as SubagentResult));
    const failed = await errorHandler({ task: 'x' }, { guildId: 'g1' }) as { error?: string };
    assert.match(String(failed.error), /^SUBAGENT_BUSY:/);

    let called = false;
    const sandboxHandler = createDelegateTaskHandler(async () => {
        called = true;
        return { summary: 'no', toolCallCount: 0 };
    });
    const noGuild = await sandboxHandler({ task: 'x', profile: 'sandbox' }, {}) as { error?: string };
    assert.match(String(noGuild.error), /サーバー内/);
    assert.equal(called, false);

    const throwing = createDelegateTaskHandler(async () => { throw new Error('boom'); });
    const thrown = await throwing({ task: 'x' }, { guildId: 'g1' }) as { error?: string };
    assert.match(String(thrown.error), /^DELEGATE_ERROR:/);
});

test('delegate_task is parallel-safe; agent_md stays an ordered barrier', () => {
    assert.equal(isReadOnlyTool('delegate_task', '{}'), true);
    assert.equal(isReadOnlyTool('agent_md', '{"action":"read"}'), false);
    assert.equal(isReadOnlyTool('load_skill', '{"name":"x"}'), true);
});

test('dot registration allows both profiles and needs the ALS guild scope', async () => {
    const handlers = new Map<string, (args: any) => Promise<unknown>>();
    const spawned: SpawnSubagentOptions[] = [];
    const delegateHandler = createDelegateTaskHandler(async (options) => {
        spawned.push(options);
        return { summary: 'dot サブエージェントの要約', toolCallCount: 1 };
    });
    registerDotDelegateTaskTool({
        registerTool: (definition: any, handler: any) => handlers.set(definition.function.name, handler),
    } as any, delegateHandler);
    const handler = handlers.get('delegate_task');
    assert.ok(handler);

    const withoutScope = await handler!({ task: 'x' }) as { error?: string };
    assert.match(String(withoutScope.error), /サーバー情報/);
    assert.equal(spawned.length, 0);

    // sandbox is allowed for dot and the ALS guild context reaches the subagent
    const sandbox = await dotDelegateScope.run({ guildId: 'g1', channelId: 'c1' },
        () => handler!({ task: 'sandbox で確認', profile: 'sandbox' }));
    assert.equal(sandbox, 'dot サブエージェントの要約');
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].profile, 'sandbox');
    assert.equal(spawned[0].guildId, 'g1');
    assert.equal(spawned[0].channelId, 'c1');
    assert.deepEqual(spawned[0].toolContext, { guildId: 'g1', channelId: 'c1', guild: { id: 'g1' } });

    // default stays research
    await dotDelegateScope.run({ guildId: 'g1' }, () => handler!({ task: '調べる' }));
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].profile, 'research');

    // invalid profile still errors
    const invalid = await dotDelegateScope.run({ guildId: 'g1' },
        () => handler!({ task: 'x', profile: 'other' }));
    assert.match(String((invalid as { error?: string }).error), /profile/);
    assert.equal(spawned.length, 2);
});
