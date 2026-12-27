#!/usr/bin/env bun
/**
 * バックグラウンド用 エージェント式ドパガキモード動画生成ツール
 * OpenAIChatManager のツールコール（plan_video -> add_scene -> set_thumbnail -> inspect_draft -> finalize_video）で
 * A8 Strata の KV プレフィックスキャッシュを効かせながら、毎回異なる自由な構図・アニメ調表現・2人掛け合い音声の動画を生成します。
 *
 * 使い方:
 *   bun run scripts/generate_dopagaki_shorts.ts <guildId> [--limit 3] [--record <recordId>] [--cached] [--force]
 */
import { staffMemoryList } from "../src/core/ai/StaffAIMemory.js";
import { buildEpisodeLibrary } from "../src/core/ai/EpisodeLibrary.js";
import {
    getDopagakiCatalogForGuild,
    saveDopagakiShortRecord,
} from "../src/web/services/DopagakiShortsService.js";
import { runAgentVideoDirector } from "../src/web/services/DopagakiAgentDirector.js";

const args = process.argv.slice(2);
const guildId = args.find((a) => /^\d{17,20}$/.test(a)) || "890315487962095637";
const force = args.includes("--force");
const cachedOnly = args.includes("--cached");
const limitIdx = args.indexOf("--limit");
const limit = limitIdx !== -1 ? Math.max(1, Number(args[limitIdx + 1]) || 2) : 2;
const recIdx = args.indexOf("--record");
const targetRecordId = recIdx !== -1 ? args[recIdx + 1] : null;

const memories = await staffMemoryList(guildId);
const lib = buildEpisodeLibrary([], { guildId, dailyMemories: memories });
const diaries: Array<{
    id: string;
    date: string;
    dateLabel: string;
    title: string;
    content: string;
    channelName: string;
    updatedAt: string;
}> = [];

for (const m of lib.months) {
    for (const w of m.weeks) {
        for (const d of w.diaries ?? []) {
            diaries.push({
                id: d.id,
                date: d.date,
                dateLabel: d.dateLabel,
                title: d.title,
                content: d.content,
                channelName: d.channelName || "一般",
                updatedAt: d.updatedAt,
            });
        }
    }
}
diaries.sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt));

const existingCatalog = await getDopagakiCatalogForGuild(guildId);
const targets = targetRecordId
    ? diaries.filter((d) => d.id === targetRecordId)
    : cachedOnly
      ? diaries.filter((d) => Boolean(existingCatalog[d.id]))
      : diaries.filter((d) => force || !existingCatalog[d.id]).slice(0, limit);


async function waitForStrataReady(maxWaitSec = 180) {
    const start = Date.now();
    while ((Date.now() - start) / 1000 < maxWaitSec) {
        try {
            const res = await fetch("http://100.69.76.52:8080/health");
            if (res.ok) {
                const body = await res.text();
                if (body.includes("\"loaded\": true")) return true;
            }
        } catch {}
        await new Promise((r) => setTimeout(r, 4000));
    }
    return false;
}

console.log(`[DopagakiAgentBatch] guild=${guildId} candidates=${targets.length} (cachedOnly=${cachedOnly}, force=${force})`);

for (let i = 0; i < targets.length; i++) {
    const d = targets[i];
    console.log(`[DopagakiAgentBatch] (${i + 1}/${targets.length}) Directing ${d.id} - ${d.title}`);
    const t0 = Date.now();
    try {
        await waitForStrataReady(240);
        let rec: Awaited<ReturnType<typeof runAgentVideoDirector>> | null = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                rec = await runAgentVideoDirector(
            { ...d, guildId },
            { priority: "background" },
        );
                break;
            } catch (e: any) {
                const msg = String(e?.message || e);
                if ((msg.includes("503") || msg.includes("warming up")) && attempt < 3) {
                    console.warn(`[DopagakiAgentBatch] A8 503 on attempt ${attempt}, waiting for Strata ready...`);
                    await waitForStrataReady(240);
                    continue;
                }
                throw e;
            }
        }
        if (!rec) throw new Error("no_record_generated");
        await saveDopagakiShortRecord(guildId, rec);
        const layouts = Array.from(new Set(rec.short.scenes.map((s) => s.layout || "comic-card")));
        console.log(
            `[DopagakiAgentBatch] Done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ` +
                `title="${rec.short.title}" concept="${rec.short.concept}" scenes=${rec.short.scenes.length} layouts=[${layouts.join(",")}] ` +
                `voice=${rec.audio?.voice} totalMs=${rec.audio?.totalDurationMs}`,
        );
    } catch (err) {
        console.error(`[DopagakiAgentBatch] Failed ${d.id}:`, err);
    }
}
