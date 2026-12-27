import fs from "node:fs";
import path from "node:path";
import { config } from "../src/config";
import { OpenAIChatManager } from "../src/core/ai/OpenAIChatManager";
import { extractDiaryTitleAndBody } from "../src/core/ai/StaffAIMemory";

const GUILD_ID = "890315487962095637";
const DB_FILE = path.resolve(
  __dirname,
  `../Database/guilds/${GUILD_ID}/staff-ai-memory.json`,
);
const BACKUP_FILE = `${DB_FILE}.bak_pre_library_rewrite_20261227`;
const STATE_FILE = "/tmp/pex_diary_rewrite_state.json";

const REWRITE_SYSTEM_PROMPT = [
  "あなたはDiscordサーバー「PEX鯖byこう君！」の「サーバー日記図書館」に収める蔵書を編集・清書する専属編集者です。",
  "渡された既存の日記記録をもとに、図書館のブックリーダーで読みやすく美しいMarkdown形式の日記へと丁寧に書き直してください。",
  "",
  "【出力フォーマット（厳守）】",
  "1. 1行目は必ず `# <その日の出来事を象徴する自然で印象的な日本語タイトル>` にすること（10〜32文字程度）。",
  "   - その日の具体的な話題や空気感が伝わる題名を考えること。",
  "   - 禁止: `2026-11-17 の #チャンネル の出来事` や `2026-12-27 の日記` のような日付・チャンネル名だけの機械的なタイトル。タイトルに日付や `#チャンネル名` を入れないこと（図書館の表紙に別表示されるため）。",
  "2. タイトル直下に、その日の流れや雰囲気を1〜2文でそっと紹介する導入段落を置くこと。",
  "3. 本文は話題や時間帯のまとまりごとに **`## ` 見出し** を付けて構成すること（図書館の「目次」として機能します）。",
  "   - 情報量が少ない日は 1〜2 個、話題が多い日は 3〜5 個の簡潔で分かりやすい `## ` 見出しにすること。",
  "4. 丁寧で自然な日本語（落ち着いた「です・ます調」）に統一すること。",
  "   - 重要な固有名詞・作品名・キーワードは `**太字**` で適度に強調する（`** 文字 **` のように内側にスペースを入れない）。",
  "   - 箇条書き（`- `）や引用（`> `）は読みやすくなる場面だけ自然に使い、味気ない箇条書きの羅列にしないこと。",
  "",
  "【厳守する制約】",
  "- 元の記録に書かれている事実・時刻・人物名・固有名詞・出来事は漏れなく正確に残し、創作・誇張・勝手な推測は一切足さないこと。",
  "- 中国語簡体字の混入・不自然な直訳・誤字・文字化け・壊れたMarkdown記号をすべて綺麗に整えること。",
  "- 解説や前置き・後書き（「書き直しました」等）は一切書かず、清書した日記のMarkdown本文のみを出力すること。",
].join("\n");

interface DailyRecord {
  id: string;
  sourceChannelId?: string;
  sourceChannelName?: string;
  kind: string;
  guildId: string;
  day: string;
  title: string;
  content: string;
  evidenceCount?: number;
  updatedAt: string;
  editedByStaff?: boolean;
}

function loadDoneSet(): Set<string> {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      if (Array.isArray(parsed?.doneIds)) return new Set(parsed.doneIds);
    }
  } catch {}
  return new Set();
}

function saveDoneSet(done: Set<string>) {
  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), count: done.size, doneIds: [...done] }, null, 2),
    "utf8",
  );
}

function atomicWriteJson(filePath: string, data: unknown) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

const A8_HEALTH_URL = process.env.A8_HEALTH_URL || "http://100.69.76.52:8080/health";

async function isA8CompletelyIdle(): Promise<boolean> {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 3000);
    try {
      const res = await fetch(A8_HEALTH_URL, { signal: ac.signal });
      if (!res.ok) return false;
      const j: any = await res.json();
      if (!j?.loaded) return false;
      const live = j?.live;
      if (!live) return true;
      const state = String(live.state || "").toLowerCase();
      const queued = Number(live.queued ?? 0);
      const activeCount = Array.isArray(live.active_requests) ? live.active_requests.length : 0;
      return state === "idle" && queued === 0 && activeCount === 0;
    } finally {
      clearTimeout(t);
    }
  } catch {
    return false;
  }
}

async function waitForA8Idle(label: string): Promise<void> {
  let consecutiveIdle = 0;
  let loggedWait = false;
  while (consecutiveIdle < 2) {
    if (await isA8CompletelyIdle()) {
      consecutiveIdle++;
      if (consecutiveIdle < 2) {
        await new Promise((r) => setTimeout(r, 2500));
      }
    } else {
      consecutiveIdle = 0;
      if (!loggedWait) {
        console.log(`${label} Waiting for A8 to become idle...`);
        loggedWait = true;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function rewriteOne(rec: DailyRecord, model: string): Promise<{ title: string; content: string }> {
  const channelLabel = rec.sourceChannelName || rec.sourceChannelId || "一般";
  const userPrompt = [
    `日付: ${rec.day}`,
    `チャンネル: #${channelLabel}`,
    `現在のタイトル: ${rec.title}`,
    "",
    "【元の記録】",
    rec.content,
  ].join("\n");

  const manager = new OpenAIChatManager();
  let output = "";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout_180s")), 180000);
  try {
    await manager.streamResponseText(
      [
        { role: "system", content: REWRITE_SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      (delta) => {
        if (delta.type === "text") output += delta.text;
      },
      {
        model,
        strictModel: true,
        maxTokens: 4096,
        temperature: 1.0,
        reasoningEffort: "low",
        priority: "background",
        requestLabel: "library-batch-rewrite",
        signal: ac.signal,
        usageContext: { guildId: GUILD_ID, purpose: "memory" },
      },
    );
  } finally {
    clearTimeout(timer);
  }

  const parsed = extractDiaryTitleAndBody(output, rec.title);
  if (!parsed.content || parsed.content.length < 20) {
    throw new Error("empty_or_too_short_output");
  }
  // Ensure at least one ## heading exists for Library TOC
  if (!/^##\s+/m.test(parsed.content)) {
    parsed.content = `## ${parsed.title}\n\n${parsed.content}`;
  }
  return parsed;
}

async function main() {
  if (!fs.existsSync(BACKUP_FILE)) {
    fs.copyFileSync(DB_FILE, BACKUP_FILE);
    console.log(`[Backup] Created ${BACKUP_FILE}`);
  }

  const allRecords: DailyRecord[] = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  const dailies = allRecords
    .filter((r) => r && r.kind === "daily")
    .sort((a, b) => (a.day || "").localeCompare(b.day || "") || (a.id || "").localeCompare(b.id || ""));

  const done = loadDoneSet();
  const model = config.pexAi.dotModel || config.pexAi.channelModel || config.pexAi.model;
  console.log(`[Start] Guild=${GUILD_ID} Total=${dailies.length} AlreadyDone=${done.size} Model=${model}`);

  let completed = done.size;
  let failed = 0;

  for (let i = 0; i < dailies.length; i++) {
    const rec = dailies[i];
    if (done.has(rec.id)) continue;

    const idxLabel = `[${i + 1}/${dailies.length}] ${rec.day} (${rec.id})`;
    const t0 = Date.now();
    let ok = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await waitForA8Idle(idxLabel);
      try {
        const res = await rewriteOne(rec, model);
        rec.title = res.title;
        rec.content = res.content.slice(0, 12000);
        rec.updatedAt = new Date().toISOString();
        atomicWriteJson(DB_FILE, allRecords);
        done.add(rec.id);
        saveDoneSet(done);
        completed++;
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const elapsedMs = Date.now() - t0;
        console.log(`${idxLabel} OK (${sec}s) -> ${rec.title}`);
        ok = true;
        const cooldownMs = elapsedMs >= 60000 ? 12000 : elapsedMs >= 30000 ? 7000 : 3500;
        await new Promise((r) => setTimeout(r, cooldownMs));
        break;
      } catch (err) {
        console.error(`${idxLabel} Attempt ${attempt} failed:`, err instanceof Error ? err.message : err);
        await new Promise((r) => setTimeout(r, attempt === 1 ? 8000 : 15000));
      }
    }
    if (!ok) failed++;
  }

  console.log(`[Done] Completed=${completed}/${dailies.length} Failed=${failed}`);
}

main().catch((err) => {
  console.error("[Fatal]", err);
  process.exit(1);
});
