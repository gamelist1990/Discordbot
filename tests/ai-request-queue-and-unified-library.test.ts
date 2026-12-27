import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getAIRequestQueueSnapshot,
    runAIRequestWithPriority,
    setAIRequestQueueConcurrency,
} from '../src/core/ai/AIBackgroundWork.ts';
import { buildEpisodeLibrary } from '../src/core/ai/EpisodeLibrary.ts';
import type { GuildEpisode } from '../src/core/ai/GuildEpisodeMemory.ts';
import { DAILY_DIARY_SYSTEM_PROMPT, type StaffMemory } from '../src/core/ai/StaffAIMemory.ts';
import fs from 'node:fs';

test('runAIRequestWithPriority: foreground優先・同一優先度FIFO・再入デッドロック防止', async () => {
    setAIRequestQueueConcurrency(1);
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const p1 = runAIRequestWithPriority('dot', async () => {
        order.push('dot-1-start');
        // 再入呼び出しがデッドロックしないこと
        await runAIRequestWithPriority('foreground', async () => {
            order.push('reentrant-ok');
        });
        await firstGate;
        order.push('dot-1-end');
    });

    const p2 = runAIRequestWithPriority('dot', async () => {
        order.push('dot-2');
    });
    const p3 = runAIRequestWithPriority('foreground', async () => {
        order.push('fg-1');
    });
    const p4 = runAIRequestWithPriority('foreground', async () => {
        order.push('fg-2');
    });

    // 待機中のスナップショット検証
    const snap = getAIRequestQueueSnapshot();
    assert.equal(snap.activeSlots, 1);
    assert.equal(snap.waitingForeground, 2);
    assert.equal(snap.waitingDot, 1);

    releaseFirst();
    await Promise.all([p1, p2, p3, p4]);
    assert.deepEqual(order, ['dot-1-start', 'reentrant-ok', 'dot-1-end', 'fg-1', 'fg-2', 'dot-2']);
    setAIRequestQueueConcurrency(2);
});

test('buildEpisodeLibrary: 日記(dailyMemories)と出来事(episodes)を同一の月→週タイムラインへ統合し横断検索できる', () => {
    const episodes: GuildEpisode[] = [
        {
            id: '1568000000000000001',
            at: Date.UTC(2026, 11, 22, 12, 0),
            date: '2026-12-22',
            channelId: '1482537395986501734',
            channelName: '雑談',
            actor: 'こう君',
            summary: 'Qwen4の速度が上がったと報告した。',
            messageIds: ['1568000000000000001'],
            source: 'observed',
            recordedAt: '2026-12-22T12:05:00.000Z',
        },
    ];
    const diaries: StaffMemory[] = [
        {
            id: 'daily:channel:1482537395986501734:2026-12-23',
            kind: 'daily',
            guildId: '987654321098765432',
            day: '2026-12-23',
            title: '2026-12-23 の日記（#雑談）',
            content: '今日は朝からマイクラとAIの話で盛り上がった。新しいキュー式になってレスポンスも安定してきて嬉しい。',
            evidenceCount: 12,
            updatedAt: '2026-12-23T01:00:00.000Z',
            sourceChannelId: '1482537395986501734',
            sourceChannelName: '雑談',
        },
    ];
    const lib = buildEpisodeLibrary(episodes, { guildId: '987654321098765432', dailyMemories: diaries });
    assert.equal(lib.total, 2);
    assert.equal(lib.totalEpisodes, 1);
    assert.equal(lib.totalDiaries, 1);
    assert.equal(lib.months.length, 1);
    assert.equal(lib.months[0].weeks.length, 1);
    assert.equal(lib.months[0].weeks[0].count, 2);
    assert.equal(lib.months[0].weeks[0].diaries.length, 1);
    assert.equal(lib.months[0].weeks[0].episodes.length, 1);

    const searched = buildEpisodeLibrary(episodes, { guildId: '987654321098765432', dailyMemories: diaries, query: 'キュー式' });
    assert.equal(searched.matched, 1);
    assert.equal(searched.matchedDiaries, 1);
    assert.equal(searched.matchedEpisodes, 0);
});

test('日記プロンプトとDotパーソナルAIルールが反映されている', () => {
    assert.match(DAILY_DIARY_SYSTEM_PROMPT, /日記/);
    const dotSrc = fs.readFileSync(new URL('../src/core/ai/DiscordResidentDot.ts', import.meta.url), 'utf8');
    assert.match(dotSrc, /パーソナルAI/);
    assert.match(dotSrc, /エージェント/);
});
