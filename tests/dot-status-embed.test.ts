import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DOT_STATUS_ACTIVE_COLOR,
    DOT_STATUS_IDLE_COLOR,
    DOT_STATUS_SPINNER,
    buildDotStatusEmbed,
    progressBar,
} from '../src/core/status/DotStatusEmbed.ts';
import type { DotStatusSnapshot } from '../src/core/status/DotStatusStats.ts';

function snapshot(overrides: Partial<DotStatusSnapshot> = {}): DotStatusSnapshot {
    return {
        now: Date.UTC(2026, 11, 7, 12, 34, 56),
        active: null,
        recent: {
            sampleCount: 0, windowSize: 20,
            prefillTokensPerSecond: null, decodeTokensPerSecond: null, latencyMs: null,
        },
        totals: { generations: 0, promptTokens: 0, completionTokens: 0, usageSamples: 0 },
        model: null,
        uptimeMs: 0,
        ...overrides,
    };
}

const field = (embed: ReturnType<typeof buildDotStatusEmbed>, name: string) =>
    embed.fields.find(entry => entry.name === name);

test('idle rendering shows only real totals and no generation fields', () => {
    const embed = buildDotStatusEmbed(snapshot({
        totals: { generations: 12, promptTokens: 34_567, completionTokens: 1_234, usageSamples: 12 },
        recent: {
            sampleCount: 20, windowSize: 20,
            prefillTokensPerSecond: 812.5, decodeTokensPerSecond: 42.25, latencyMs: 3_400,
        },
        model: 'gemma-4-E4B-it',
        uptimeMs: 3_725_000,
    }));
    assert.equal(embed.color, DOT_STATUS_IDLE_COLOR);
    assert.match(field(embed, '状態')!.value, /待機中/);
    assert.equal(field(embed, '対象'), undefined);
    assert.equal(field(embed, 'Prefill'), undefined);
    assert.equal(field(embed, 'デコード'), undefined);
    assert.match(field(embed, '直近20/20世代の平均')!.value, /Prefill 平均: 812\.5 tok\/s/);
    assert.match(field(embed, '直近20/20世代の平均')!.value, /Decode 平均: 42\.3 tok\/s/);
    assert.match(field(embed, '累計（dot）')!.value, /生成回数: 12回/);
    assert.match(field(embed, '累計（dot）')!.value, /34,567 tok/);
    assert.equal(field(embed, 'モデル')!.value, 'gemma-4-E4B-it');
    assert.match(field(embed, '稼働時間')!.value, /1時間 2分/);
});

test('generating rendering shows target, kind, elapsed, spinner and measured prefill', () => {
    const embed = buildDotStatusEmbed(snapshot({
        active: {
            id: 1, kind: 'dot',
            guildId: '111', guildName: 'テスト鯖', channelId: '222', channelName: '雑談',
            model: 'gemma-4-E4B-it', startedAt: 0, elapsedMs: 5_300,
            prefill: { done: 4_109, total: 9_031, percent: 45, tokensPerSecond: 1_240.4 },
            decodeChunksPerSecond: 37.5,
        },
    }), { spinnerFrame: 2 });
    assert.equal(embed.color, DOT_STATUS_ACTIVE_COLOR);
    assert.equal(field(embed, '状態')!.value, `生成中 ${DOT_STATUS_SPINNER[2]}`);
    assert.equal(field(embed, '対象')!.value, 'テスト鯖 / #雑談');
    assert.match(field(embed, '種類')!.value, /常駐dot/);
    assert.equal(field(embed, '経過')!.value, '5.3秒');
    assert.equal(field(embed, 'Prefill')!.value,
        `${progressBar(45)} 45%（4,109 / 9,031 tok） · 1,240.4 tok/s（実測）`);
    assert.match(field(embed, 'デコード')!.value, /37\.5 チャンク\/秒（受信差分）/);
});

test('unavailable figures are omitted instead of fabricated', () => {
    const embed = buildDotStatusEmbed(snapshot({
        active: {
            id: 2, kind: 'staff',
            guildId: '999', guildName: null, channelId: null, channelName: null,
            model: null, startedAt: 0, elapsedMs: 2_000,
            prefill: null, decodeChunksPerSecond: null,
        },
    }));
    assert.match(field(embed, '状態')!.value, /生成中/);
    assert.equal(field(embed, '対象')!.value, '999', 'guild id is shown when no readable name exists');
    assert.match(field(embed, '種類')!.value, /スタッフAIタスク/);
    assert.equal(field(embed, 'Prefill'), undefined);
    assert.equal(field(embed, 'デコード'), undefined);
    assert.equal(embed.fields.some(entry => entry.name.includes('平均')), false);
    assert.equal(field(embed, '累計（dot）'), undefined);
    assert.equal(field(embed, 'モデル'), undefined);
    assert.equal(embed.fields.some(entry => /推定|approx|~/.test(entry.value)), false);
});

test('idle timestamp is minute-rounded so a 2s tick does not change the payload', () => {
    const first = buildDotStatusEmbed(snapshot({ now: 60_000 + 5_000 }));
    const second = buildDotStatusEmbed(snapshot({ now: 60_000 + 7_000 }));
    assert.equal(first.timestamp, second.timestamp);
    assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test('progressBar clamps and never renders a negative width', () => {
    assert.equal(progressBar(-10), '░'.repeat(10));
    assert.equal(progressBar(0), '░'.repeat(10));
    assert.equal(progressBar(50), '█'.repeat(5) + '░'.repeat(5));
    assert.equal(progressBar(999), '█'.repeat(10));
});
