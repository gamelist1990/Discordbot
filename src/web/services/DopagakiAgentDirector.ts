import crypto from "node:crypto";
import { config } from "../../config.js";
import type { AIRequestPriority } from "../../core/ai/AIBackgroundWork.js";
import { OpenAIChatManager } from "../../core/ai/OpenAIChatManager.js";
import { Logger } from "../../utils/Logger.js";
import { renderUnifiedProgramToPng, validateCanvasCode } from "./DopagakiCanvasSandbox.js";
import {
    type DopagakiDiaryInput,
    type DopagakiScene,
    type DopagakiShortRecord,
    type DopagakiShortScript,
    type DopagakiThumbnail,
    type SceneRole,
    type SceneTransition,
    type ShortMood,
    type VisualTheme,
} from "./DopagakiShortsService.js";
import {
    synthesizeDopagakiAudio,
    type BgmStyle,
    type VoiceCastId,
    type VoiceDelivery,
} from "./DopagakiTtsService.js";
import { runVisualArtCritic, saveThumbnailPngFromProgram, type VisualReviewResult } from "./DopagakiVisualCritic.js";

const AGENT_SCHEMA_VERSION = 7;
const DIRECTOR_REVISION = "v9-unified-canvas2d-vision-loop";

const SIMPLIFIED_CHINESE_RE =
    /[这们为个说对时么过还让给从现经进开问题视频简欢谢错觉应该总结终极场签颜头电车门马鸟鱼龙风书长东乐买卖习乡产亲亿仅优伟传伤伦伪侧侨储兰兴养兽军农冻净凑凭凯击划刘则刚创删剂剧劝办务励劲劳势汇华协单卫厂历厉压厌厕县变叹吓吗听启员响哑哗唤啥啸喷尝嘱严丧临丽举义乌乔乱争亏仑仓仪价众伞佣俩倾偿儿党写凤关发动话语请读认识记试谈谁调课论设许证评词译诗诚详误诺诸谅谐谨谱贝贞负贡财责贤败账货质贪贫购贮贯贰贱贴贵贷贸费贺贼贾贿资赏赔赖赛赞赠赢见观规览]/u;

const ALLOWED_MOODS = new Set<ShortMood>(["hype", "chaos", "chill", "comedy", "mystery", "wholesome"]);
const ALLOWED_ROLES = new Set<SceneRole>(["hook", "setup", "twist", "climax", "punchline", "outro"]);
const ALLOWED_TRANSITIONS = new Set<SceneTransition>(["cut", "flash", "zoom-punch", "slide-up", "glitch"]);
const ALLOWED_BGM_STYLES = new Set<BgmStyle>(["beatbox-rap", "musical-show", "anime-op", "variety-pop", "lofi-chill", "news-tension", "none"]);
const ALLOWED_VOICES = new Set<VoiceCastId>(["nanami", "keita", "mika", "saki", "ren", "daiki", "ava", "andrew"]);
const ALLOWED_DELIVERIES = new Set<VoiceDelivery>(["normal", "rap", "musical", "chorus", "hype", "chill"]);
const ALLOWED_SUB_STYLES = new Set(["cinema", "variety", "manga", "minimal", "none"]);

const DIRECTOR_SYSTEM_PROMPT = `あなたは日本最高峰のアニメ映像監督・クリエイティブコーダー・モーションデザイナー・音楽プロデューサーです。
Discordサーバーの日記1本を元に、**共通テンプレートを一切使わない、完全オリジナル60fps HTML5 Canvas2D映像作品（360×640 縦型ショート）** を1から自律制作してください。

【出力フォーマット（厳守）】
必ず **2つのMarkdownコードブロック** だけを出力してください：
1つ目: \`\`\`json ... \`\`\`（作品の企画・アートディレクション・BGM・5〜6シーンの音声台本メタデータ）
2つ目: \`\`\`js ... \`\`\`（作品全体の60fps Canvas2D描画プログラム全文。\`function drawThumbnail(ctx, W, H, fx)\` と \`function drawScene(sceneIndex, ctx, W, H, t, p, beat, cue, fx)\` を定義すること！）

【JSON仕様（1つ目のコードブロック）】
{
  "title": "パンチのある動画タイトル（22文字以内）",
  "artDirection": "この作品だけの独自ビジュアル世界観・色彩・書体・描画手法（他作品と絶対に被らないこと！）",
  "concept": "演出コンセプト（70文字以内）",
  "bgmStyle": "beatbox-rap" | "musical-show" | "anime-op" | "variety-pop" | "lofi-chill" | "news-tension",
  "subtitleStyle": "cinema" | "variety" | "manga" | "minimal" | "none",
  "mood": "hype" | "chaos" | "chill" | "comedy" | "mystery" | "wholesome",
  "bpm": 90〜154の数値,
  "tags": ["タグ1", "タグ2", "タグ3"],
  "thumbBadge": "2〜6文字タグ",
  "scenes": [
    {
      "role": "hook" | "setup" | "twist" | "climax" | "punchline" | "outro",
      "voice": "nanami" | "keita" | "mika" | "saki" | "ren" | "daiki" | "ava" | "andrew",
      "delivery": "normal" | "rap" | "musical" | "chorus" | "hype" | "chill",
      "rate": "+20%",
      "narration": "14〜36文字のキレある自然な日本語セリフ／ラップ小節／ミュージカル掛け合い（簡体字・絵文字厳禁・棒読み厳禁！）",
      "headline": "短い見出し（16文字以内）",
      "bgColor": "#0f172a",
      "accentColor": "#facc15",
      "transition": "cut" | "flash" | "zoom-punch" | "slide-up" | "glitch"
    }
  ]
}
※ scenes は 5〜6個。8人のキャスト（nanami=明るめ女性, keita=勢い男性, mika=元気ハイトーン女子, saki=艶お姉さん, ren=低音クールMC, daiki=熱血少年, ava=バイリンガル女性MC, andrew=バイリンガル男性MC）から2〜5人でテンポよく掛け合い！

【JavaScript Canvas2D プログラム仕様（2つ目のコードブロック）】
- 共通テンプレートは一切なし！あなたの \`drawScene(sceneIndex, ctx, W, H, t, p, beat, cue, fx)\` がそのまま画面100%を60fps描画します！
- 使える引数＆ヘルパー：
  - \`W = 360\`, \`H = 640\`, \`t\` (シーン経過秒), \`p\` (0..1進行度), \`beat\` (0..1 BPMビートキック), \`cue\` (今喋っている語句)
  - \`fx.clamp(v,a,b)\`, \`fx.lerp(a,b,t)\`, \`fx.easeOut(t)\`, \`fx.easeInOut(t)\`, \`fx.easeBack(t)\`
  - \`fx.rand(seed)\`（※決定論的乱数！Math.randomは使わずfx.rand(i)を使うこと）
  - \`fx.roundRect(ctx,x,y,w,h,r)\`
  - \`fx.glow(ctx,x,y,r,color,alpha)\`（夕日・ネオン・ライト・ボケ光）
  - \`fx.speedLines(ctx,cx,cy,count,color,alpha,rot)\`（アニメ集中線）
  - \`fx.wrapText(ctx,text,x,y,maxW,lineH,{align,fill,stroke,strokeW,maxLines})\`（見切れゼロ自動折り返し縁取り文字！）
  - \`fx.verticalText(ctx,text,x,y,stepY,{fill,stroke,strokeW})\`（美しい日本語縦書き！）
  - フォント：\`"Noto Sans CJK JP"\` / \`"Noto Serif CJK JP"\` / \`"Noto Sans Mono CJK JP"\`
- **圧倒的な映像精密さ＆独自性のルール**：
  1. 共通ヘルパー関数（夜景ビル群40棟＋300窓、アニメ調キャラの左右対称な瞳・ハイライト・髪束・瞬き、3D回転マイクラブロック、舞台スポットライト、ビート同期32本スペクトラム、走査線＆グリッチ、スクリーントーン等）を自分で定義し、**すべてのシーンとサムネイルを4層以上（背景美術＋光影＋精密な主役モチーフ＋高コントラスト日本語タイポグラフィ）で圧倒的に描き込むこと！**
  2. **シーン0〜5すべてで構図・カメラアングル・配色トーンを劇的に変えること！**
  3. **UIセーフゾーン厳守**：背景美術は \`0..360 × 0..640\` 全面に描きつつ、**主役と全テキストは必ず \`x: 18〜286, y: 58〜510\` の内側**に収めること（右端 \`x > 296\` と下端 \`y > 535\` はスマホUIと被る危険領域！）。テキストは必ず \`fx.wrapText\`（\`maxW <= 250\`）または \`fx.verticalText\` を使い、縁取り（\`stroke\`）か座布団で絶対に読める高コントラストにすること！
  4. \`window / document / fetch / eval / setTimeout\` 等のDOM/外部APIは使用禁止。純粋なCanvas2DとMathとfxのみ！
  5. 簡体字厳禁。元日記の固有名詞・事実は捏造しないこと。`;

function cleanStr(v: unknown, maxLen: number, fb = ""): string {
    if (typeof v !== "string") return fb;
    const s = v
        .replace(/<\/?[a-zA-Z0-9_-]+[^>]*>?/g, "")
        .replace(/[*_`#~>]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!s) return fb;
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeHex(v: unknown, fb: string): string {
    if (typeof v !== "string") return fb;
    const t = v.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(t)) return t.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(t)) return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toLowerCase();
    return fb;
}

function resolveVoiceId(raw: unknown): VoiceCastId {
    const s = String(raw || "nanami").trim().toLowerCase();
    if (ALLOWED_VOICES.has(s as VoiceCastId)) return s as VoiceCastId;
    for (const v of ALLOWED_VOICES) {
        if (s.includes(v)) return v;
    }
    return "nanami";
}

function extractFencedBlock(raw: string, langs: string[]): string | null {
    const re = /```([a-zA-Z0-9_-]*)\s*\n([\s\S]*?)```/g;
    let best: string | null = null;
    for (const m of raw.matchAll(re)) {
        const lang = (m[1] || "").toLowerCase();
        const body = (m[2] || "").trim();
        const looksLikeJs = langs.includes("js") && (body.includes("drawScene") || body.includes("ctx."));
        const langMatch = langs.includes(lang) || (!lang && looksLikeJs);
        if (langMatch && body.length > (best?.length || 0)) {
            best = body;
        }
    }
    if (!best && langs.includes("js")) {
        const open = raw.match(/```(?:js|javascript|ts)?\s*\n([\s\S]*)$/i);
        if (open && (open[1].includes("drawScene") || open[1].includes("ctx."))) {
            return open[1].replace(/```\s*$/, "").trim();
        }
        const idxThumb = raw.search(/(?:function|const|let|var)\s+drawThumbnail\b/);
        const idxScene = raw.search(/(?:function|const|let|var)\s+drawScene\b/);
        const start = idxThumb !== -1 && (idxScene === -1 || idxThumb < idxScene) ? idxThumb : idxScene;
        if (start !== -1) return raw.slice(start).replace(/```\s*$/, "").trim();
    }
    return best;
}

function parseJsonSafe(raw: string | null): any | null {
    if (!raw) return null;
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s === -1 || e <= s) return null;
    const slice = raw.slice(s, e + 1);
    try {
        return JSON.parse(slice);
    } catch {
        // Clean JS-style comments & trailing commas before giving up
        try {
            const cleaned = slice
                .replace(/\/\*[^]*?\*\//g, "")
                .replace(/^\s*\/\/.*$/gm, "")
                .replace(/,\s*([}\]])/g, "$1");
            return JSON.parse(cleaned);
        } catch {
            return null;
        }
    }
}

function testAllTargets(program: string, sceneCount: number): { ok: boolean; errors: string[]; avgStdDev: number; avgEdge: number } {
    const check = validateCanvasCode(program);
    if (!check.ok) return { ok: false, errors: [check.error || "invalid_code"], avgStdDev: 0, avgEdge: 0 };

    const errors: string[] = [];
    let sumStd = 0;
    let sumEdge = 0;
    let tested = 0;

    const th = renderUnifiedProgramToPng(check.code, "thumb", { t: 1.0, p: 0.5, beat: 0.4 });
    if (!th.ok) errors.push(`drawThumbnail: ${th.error}`);
    else {
        sumStd += th.visualStdDev;
        sumEdge += th.edgeRatio;
        tested++;
    }

    for (let i = 0; i < sceneCount; i++) {
        const r = renderUnifiedProgramToPng(check.code, i, { t: 1.5, p: 0.65, beat: 0.45, cue: "テスト" });
        if (!r.ok) errors.push(`drawScene(${i}): ${r.error}`);
        else {
            sumStd += r.visualStdDev;
            sumEdge += r.edgeRatio;
            tested++;
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        avgStdDev: tested ? Number((sumStd / tested).toFixed(1)) : 0,
        avgEdge: tested ? Number((sumEdge / tested).toFixed(3)) : 0,
    };
}

async function waitForA8Health(maxWaitSec = 240): Promise<void> {
    const t0 = Date.now();
    while ((Date.now() - t0) / 1000 < maxWaitSec) {
        try {
            const r = await fetch("http://100.69.76.52:8080/health");
            if (r.ok && (await r.text()).includes(`"loaded": true`)) return;
        } catch {}
        await new Promise((r) => setTimeout(r, 4000));
    }
}

async function callModel(
    mgr: OpenAIChatManager,
    messages: any[],
    guildId: string,
    label: string,
    priority: AIRequestPriority,
): Promise<string> {
    const model = config.pexAi.dotModel || config.pexAi.channelModel || config.pexAi.model;
    for (let attempt = 1; attempt <= 4; attempt++) {
        let out = "";
        try {
            await mgr.streamResponseText(
                messages,
                (d) => {
                    if (d.type === "text" && d.text) out += d.text;
                },
                {
                    model,
                    strictModel: true,
                    maxTokens: 28672,
                    temperature: 1.0,
                    reasoningEffort: "xhigh",
                    priority,
                    requestLabel: label,
                    usageContext: { guildId, purpose: label },
                },
            );
            return out;
        } catch (err: any) {
            const msg = String(err?.message || err);
            if ((msg.includes("503") || msg.includes("warming up") || msg.includes("ECONNREFUSED")) && attempt < 4) {
                Logger.warn(`[DopagakiV9] ${label} hit transient 503 (attempt ${attempt}), waiting for A8 Strata...`);
                await waitForA8Health(240);
                continue;
            }
            throw err;
        }
    }
    return "";
}

export async function runAgentVideoDirector(
    diary: DopagakiDiaryInput,
    options: { priority?: AIRequestPriority } = {},
): Promise<DopagakiShortRecord> {
    const priority: AIRequestPriority = options.priority ?? "background";
    const model = config.pexAi.dotModel || config.pexAi.channelModel || config.pexAi.model;
    const sourceHash = crypto
        .createHash("sha256")
        .update(`${AGENT_SCHEMA_VERSION}|${DIRECTOR_REVISION}|${diary.id}|${diary.updatedAt}|${diary.title}|${diary.content}`)
        .digest("hex")
        .slice(0, 16);

    const mgr = new OpenAIChatManager();
    const trimmedDiary = diary.content.length > 2600 ? `${diary.content.slice(0, 2600)}\n…(以下略)` : diary.content;

    const initialPrompt = [
        `以下のDiscordサーバー日記から、共通テンプレート一切なしの【完全オリジナル60fps Canvas2D縦型ショート動画】を制作してください！`,
        `- チャンネル: #${diary.channelName || "一般"}`,
        `- 日付: ${diary.date} (${diary.dateLabel})`,
        `- タイトル: ${diary.title}`,
        `- 本文:\n${trimmedDiary}`,
        ``,
        `この日記の世界観に最も刺さる完全オリジナルのアートディレクション・BGMジャンル（beatbox-rap / musical-show / anime-op / variety-pop / lofi-chill / news-tension）・複数話者の掛け合いを自由に発明し、`,
        `1つ目に \`\`\`json\`\`\` メタデータ、2つ目に \`\`\`js\`\`\` で \`drawThumbnail(ctx, W, H, fx)\` と \`drawScene(sceneIndex, ctx, W, H, t, p, beat, cue, fx)\` の完全動作コードを出力してください！`,
    ].join("\n");

    const history: any[] = [
        { role: "system", content: DIRECTOR_SYSTEM_PROMPT },
        { role: "user", content: initialPrompt },
    ];

    Logger.info(`[DopagakiV9] Phase 1A: Generating art direction & voice script JSON for ${diary.id}`);
    history[1].content = [
        `以下のDiscordサーバー日記から、共通テンプレート一切なしの【完全オリジナル60fps Canvas2D縦型ショート動画】の企画・アートディレクション・BGM・音声台本を設計してください。`,
        `- チャンネル: #${diary.channelName || "一般"}`,
        `- 日付: ${diary.date} (${diary.dateLabel})`,
        `- タイトル: ${diary.title}`,
        `- 本文:\n${trimmedDiary}`,
        ``,
        `まずは 1つ目の \`\`\`json\`\`\` メタデータ（title, artDirection, concept, bgmStyle, subtitleStyle, mood, bpm, tags, thumbBadge, scenes[5〜6個]）だけを出力してください。JSコードは次のターンで書きます。`,
    ].join("\n");

    let scriptReply = await callModel(mgr, history, diary.guildId, "library-dopagaki-v9-script", priority);
    history.push({ role: "assistant", content: scriptReply });
    let metaJson = parseJsonSafe(extractFencedBlock(scriptReply, ["json"]) || scriptReply);
    if (!metaJson || !Array.isArray(metaJson.scenes) || metaJson.scenes.length < 3) {
        Logger.warn(`[DopagakiV9] Phase 1A JSON parse failed (len=${scriptReply.length}), retrying once...`);
        history.push({ role: "user", content: "有効な厳密JSON（コメント・末尾カンマなし、scenes配列5〜6個）のみを ```json``` ブロックで出力してください。" });
        scriptReply = await callModel(mgr, history, diary.guildId, "library-dopagaki-v9-script-retry", priority);
        history.push({ role: "assistant", content: scriptReply });
        metaJson = parseJsonSafe(extractFencedBlock(scriptReply, ["json"]) || scriptReply);
    }
    if (!metaJson || !Array.isArray(metaJson.scenes) || metaJson.scenes.length < 3) {
        throw new Error(`v9_script_parse_failed: hasJson=${Boolean(metaJson)} scenes=${metaJson?.scenes?.length || 0}`);
    }

    Logger.info(`[DopagakiV9] Phase 1B: Generating unified 60fps Canvas2D visual program (${metaJson.scenes.length} scenes) for ${diary.id}`);
    history.push({
        role: "user",
        content: [
            `完璧な企画です！続いて、この作品のアートディレクション「${metaJson.artDirection}」を体現する **完全オリジナルの 60fps HTML5 Canvas2D 描画プログラム全文** を、1つの \`\`\`js\`\`\` コードブロックで出力してください。`,
            "必須関数: function drawThumbnail(ctx, W, H, fx) と function drawScene(sceneIndex, ctx, W, H, t, p, beat, cue, fx)（sceneIndex は 0〜${metaJson.scenes.length - 1} を全分岐実装！）。",
            `forループによる精密な背景美術（30〜150要素）・光影（fx.glow）・精密な主役モチーフ・高コントラスト日本語タイポグラフィ（fx.wrapText / fx.verticalText、主役と文字は x:18..286, y:58..510 内！）を圧倒的クオリティで描き込んでください。コード全体は共通ヘルパーを活用して130〜230行（約4,500〜8,500文字）に洗練させ、途中で切れない完全な動作コードとして必ずコードブロックを閉じてください。`,
        ].join("\n"),
    });
    const codeReply = await callModel(mgr, history, diary.guildId, "library-dopagaki-v9-canvas", priority);
    history.push({ role: "assistant", content: codeReply });
    let currentProgram = extractFencedBlock(codeReply, ["js", "javascript", "ts"]) || "";
    if (!currentProgram) {
        Logger.warn(`[DopagakiV9] Phase 1B code extraction failed (replyLen=${codeReply.length}), head=${codeReply.slice(0, 160)}`);
        throw new Error(`v9_code_parse_failed: replyLen=${codeReply.length}`);
    }

    const title = cleanStr(metaJson.title, 26, cleanStr(diary.title, 24, "サーバー日記ショート"));
    const artDirection = cleanStr(metaJson.artDirection, 120, "オリジナルCanvas2D映像");
    const concept = cleanStr(metaJson.concept, 95, "オリジナルショート");
    const bgmStyle: BgmStyle = ALLOWED_BGM_STYLES.has(metaJson.bgmStyle) ? metaJson.bgmStyle : "variety-pop";
    const subtitleStyle: "cinema" | "variety" | "manga" | "minimal" | "none" = ALLOWED_SUB_STYLES.has(metaJson.subtitleStyle)
        ? metaJson.subtitleStyle
        : "minimal";
    const mood: ShortMood = ALLOWED_MOODS.has(metaJson.mood) ? metaJson.mood : "comedy";
    const bpm = Number.isFinite(Number(metaJson.bpm)) ? Math.max(88, Math.min(156, Math.round(Number(metaJson.bpm)))) : 124;
    const tags: string[] = Array.isArray(metaJson.tags)
        ? metaJson.tags.map((x: unknown) => cleanStr(x, 16, "").replace(/^#/, "")).filter(Boolean).slice(0, 3)
        : [diary.channelName.slice(0, 12) || "日記", "PEX図書館"];
    const thumbBadge = cleanStr(metaJson.thumbBadge, 6, "注目");

    const defaultDeliv: VoiceDelivery =
        bgmStyle === "beatbox-rap" ? "rap" : bgmStyle === "musical-show" ? "musical" : bgmStyle === "lofi-chill" ? "chill" : "normal";

    const scenes: DopagakiScene[] = (metaJson.scenes as any[]).slice(0, 6).map((raw: any, i: number) => {
        const nar = cleanStr(raw?.narration, 64, "つづきを見てみよう。").replace(SIMPLIFIED_CHINESE_RE, "");
        return {
            id: i + 1,
            role: ALLOWED_ROLES.has(raw?.role) ? raw.role : i === 0 ? "hook" : "setup",
            layout: "full-canvas",
            voice: resolveVoiceId(raw?.voice),
            delivery: ALLOWED_DELIVERIES.has(raw?.delivery) ? raw.delivery : defaultDeliv,
            rate: typeof raw?.rate === "string" && /^[+-]?\d{1,2}%$/.test(raw.rate.trim()) ? raw.rate.trim() : "+20%",
            pitch: "+0Hz",
            durationMs: Math.max(1800, Math.min(4800, nar.length * 115)),
            audioStartMs: 0,
            audioEndMs: 0,
            kicker: "",
            headline: cleanStr(raw?.headline, 20, ""),
            caption: "",
            narration: nar,
            cues: [],
            highlightWord: "",
            onomatopoeia: "",
            stampDanmaku: [],
            textPosition: "none",
            subtitleStyle,
            bgStart: normalizeHex(raw?.bgColor, "#0f172a"),
            bgEnd: normalizeHex(raw?.bgColor, "#0f172a"),
            accentColor: normalizeHex(raw?.accentColor, "#facc15"),
            textColor: "#ffffff",
            cameraMotion: "zoom-in",
            transition: ALLOWED_TRANSITIONS.has(raw?.transition) ? raw.transition : "cut",
            svgMotion: "float",
            speedLines: "none",
            seType: "swoosh",
            svgArt: "",
            visualNote: artDirection.slice(0, 60),
        };
    });

    Logger.info(
        `[DopagakiV9] Draft parsed: title="${title}" art="${artDirection}" bgm=${bgmStyle}@${bpm} scenes=${scenes.length} codeLen=${currentProgram.length}`,
    );

    // Phase 2: Instant node-canvas execution & auto-debug loop (max 2 attempts)
    for (let fixAttempt = 1; fixAttempt <= 2; fixAttempt++) {
        const test = testAllTargets(currentProgram, scenes.length);
        Logger.info(`[DopagakiV9] Exec check #${fixAttempt}: ok=${test.ok} stdDev=${test.avgStdDev} edge=${test.avgEdge} errs=${test.errors.length} [${test.errors.slice(0,2).join(" | ")}]`);
        if (test.ok) break;
        const fixPrompt = `Canvas2Dプログラムに実行エラーがありました：\n${test.errors.join("\n")}\n\nエラーをすべて修正した完全な \`\`\`js\`\`\` コードブロック全文（drawThumbnail と drawScene を含む）だけを出力してください。`;
        history.push({ role: "user", content: fixPrompt });
        const fixedReply = await callModel(mgr, history, diary.guildId, "library-dopagaki-v9-fix", priority);
        history.push({ role: "assistant", content: fixedReply });
        const nextCode = extractFencedBlock(fixedReply, ["js", "javascript"]);
        if (nextCode) currentProgram = nextCode;
    }

    const thumbObj: DopagakiThumbnail = {
        title: title.slice(0, 18),
        subtitle: "",
        badge: thumbBadge,
        layoutStyle: "full-art",
        bgStart: scenes[0]?.bgStart || "#0f172a",
        bgEnd: scenes[0]?.bgStart || "#0f172a",
        accentColor: scenes[0]?.accentColor || "#facc15",
        svgArt: "",
        thumbUrl: `/api/library/${encodeURIComponent(diary.guildId)}/shorts/${encodeURIComponent(diary.id)}/thumb?v=${encodeURIComponent(sourceHash)}`,
    };

    // Phase 3: REAL MULTIMODAL VISION SELF-REVIEW & AUTONOMOUS SELF-IMPROVEMENT LOOP (up to 3 visual rounds!)
    // BOTH the Vision Art Critic AND the Director SEE the actual rendered Contact Sheet PNG!
    let bestProgram = currentProgram;
    let bestReview: VisualReviewResult | null = null;
    const maxVisionRounds = 3;

    for (let round = 1; round <= maxVisionRounds; round++) {
        const review = await runVisualArtCritic({
            guildId: diary.guildId,
            sourceHash,
            round,
            title,
            artDirection,
            concept,
            scenes,
            thumbnail: thumbObj,
            canvasProgram: currentProgram,
            priority,
        });

        if (!bestReview || review.scores.overall >= bestReview.scores.overall) {
            bestReview = review;
            bestProgram = currentProgram;
        }

        if (review.approved) {
            Logger.info(`[DopagakiV9] 🎉 Vision APPROVED on round ${round}! overall=${review.scores.overall}`);
            break;
        }
        if (round >= maxVisionRounds) {
            Logger.info(`[DopagakiV9] Completed ${maxVisionRounds} Vision rounds. Selecting best overall=${bestReview.scores.overall}`);
            break;
        }

        // Feed the ACTUAL rendered PNG contact sheet + exact Vision critiques directly back to the Director!
        const critiqueLines = [
            `これがあなたが書いた Canvas2D コードの実際のレンダリング画像（Round ${round}）です！`,
            `厳格なVisionアートディレクター審査は【未承認】でした：`,
            `- 総合: ${review.scores.overall}/10（精密さ=${review.scores.visualPrecision}, 独自性=${review.scores.originality}, 構図/UI被り=${review.scores.compositionAndSafeZone}, シーン変化=${review.scores.visualVariety}, サムネ=${review.scores.thumbnailImpact}）`,
            `- 総評: ${review.summary}`,
            ...(review.deterministicDefects.length > 0 ? [`- 機械検出欠陥:\n  ${review.deterministicDefects.join("\n  ")}`] : []),
            ...(review.critiques.length > 0
                ? [
                      `- シーン別・具体的改善指示:\n` +
                          review.critiques.map((c) => `  [${c.target}] 欠陥: ${c.issue} → 修正: ${c.concreteFix}`).join("\n"),
                  ]
                : []),
            ``,
            `【あなたのミッション】`,
            `添付の実画像を自分の目でしっかり見て、指摘された弱シーン（${review.weakTargets.join(", ") || "全体"}）とサムネイルを**圧倒的に精密・美しく・見切れゼロ・水色UI枠被りゼロ**に描き直してください！`,
            `改良版の完全な \`\`\`js\`\`\` コードブロック全文（drawThumbnail と drawScene を含む）だけを出力してください。`,
        ].join("\n");

        const upgradeMessages = [
            { role: "system", content: DIRECTOR_SYSTEM_PROMPT },
            {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: `作品「${title}」（アートディレクション: ${artDirection}）の現在のCanvas2Dコード:\n\`\`\`js\n${currentProgram}\n\`\`\`\n\n${critiqueLines}`,
                    },
                    { type: "image_url", image_url: { url: review.contactSheetDataUrl, detail: "high" } },
                ],
            },
        ];

        Logger.info(`[DopagakiV9] Round ${round} -> Sending rendered PNG + critiques to Director for autonomous self-improvement...`);
        const upgradeReply = await callModel(mgr, upgradeMessages, diary.guildId, `library-dopagaki-v9-improve-r${round}`, priority);
        const improvedCode = extractFencedBlock(upgradeReply, ["js", "javascript"]);
        if (!improvedCode) {
            Logger.warn(`[DopagakiV9] Round ${round} upgrade returned no JS block; keeping best.`);
            break;
        }

        // Verify improved code executes cleanly (with 1 auto-debug pass if needed)
        let candidate = improvedCode;
        const execCheck = testAllTargets(candidate, scenes.length);
        if (!execCheck.ok) {
            Logger.warn(`[DopagakiV9] Round ${round} improved code had exec error: ${execCheck.errors.join("; ")} — auto-fixing...`);
            const fixReply = await callModel(
                mgr,
                [
                    { role: "system", content: DIRECTOR_SYSTEM_PROMPT },
                    {
                        role: "user",
                        content: `以下の改良版Canvas2Dコードに実行エラーがありました：\n${execCheck.errors.join("\n")}\n\n\`\`\`js\n${candidate}\n\`\`\`\n\nエラーを修正した完全な \`\`\`js\`\`\` コード全文のみ出力してください。`,
                    },
                ],
                diary.guildId,
                `library-dopagaki-v9-improve-fix-r${round}`,
                priority,
            );
            const fixed = extractFencedBlock(fixReply, ["js", "javascript"]);
            if (fixed && testAllTargets(fixed, scenes.length).ok) {
                candidate = fixed;
            } else {
                Logger.warn(`[DopagakiV9] Auto-fix still failed; keeping previous working program.`);
                continue;
            }
        }
        currentProgram = candidate;
    }

    // Save the final best thumbnail PNG to disk
    await saveThumbnailPngFromProgram(diary.guildId, sourceHash, bestProgram);

    const script: DopagakiShortScript = {
        title,
        concept,
        renderMode: "canvas-program",
        artDirection,
        canvasProgram: bestProgram,
        hookLine: scenes[0]?.headline || scenes[0]?.narration.slice(0, 28) || title,
        mood,
        visualTheme: "film-journal",
        bgmStyle,
        bpm,
        tags,
        outroTeaser: "次のショートへスワイプ！",
        thumbnail: thumbObj,
        scenes,
    };

    const tts = await synthesizeDopagakiAudio(
        diary.guildId,
        sourceHash,
        mood,
        scenes.map((s) => ({
            id: s.id,
            narration: s.narration,
            headline: s.headline,
            caption: s.caption,
            voice: s.voice,
            rate: s.rate,
            pitch: s.pitch,
            delivery: s.delivery,
        })),
        { bgmStyle, bpm },
    );

    const timedScenes = tts
        ? scenes.map((sc) => {
              const t = tts.scenes.find((x) => x.id === sc.id);
              return t
                  ? { ...sc, durationMs: t.durationMs, audioStartMs: t.audioStartMs, audioEndMs: t.audioEndMs, cues: t.cues }
                  : sc;
          })
        : scenes;

    const vr = bestReview!;
    const record: DopagakiShortRecord = {
        schemaVersion: AGENT_SCHEMA_VERSION,
        recordId: diary.id,
        guildId: diary.guildId,
        sourceUpdatedAt: diary.updatedAt,
        sourceHash,
        generatedAt: new Date().toISOString(),
        model,
        audio: tts
            ? {
                  ready: true,
                  voice: tts.voice,
                  bgmStyle: tts.bgmStyle,
                  hasBgm: tts.hasBgm,
                  totalDurationMs: tts.totalDurationMs,
                  url: `/api/library/${encodeURIComponent(diary.guildId)}/shorts/${encodeURIComponent(diary.id)}/audio?v=${encodeURIComponent(sourceHash)}`,
              }
            : {
                  ready: false,
                  voice: "",
                  bgmStyle,
                  hasBgm: false,
                  totalDurationMs: timedScenes.reduce((a, s) => a + s.durationMs, 0),
                  url: null,
              },
        diaryMeta: {
            title: diary.title,
            date: diary.date,
            dateLabel: diary.dateLabel,
            channelName: diary.channelName,
        },
        review: {
            scores: {
                hook: vr.scores.thumbnailImpact,
                fidelity: vr.scores.originality,
                japaneseTempo: vr.scores.visualVariety,
                svgVisual: vr.scores.visualPrecision,
                readability: vr.scores.compositionAndSafeZone,
                overall: vr.scores.overall,
            },
            passed: vr.approved,
            iterations: maxVisionRounds,
            selectedIteration: maxVisionRounds,
            critiques: [vr.summary, ...vr.critiques.map((c) => `${c.target}: ${c.issue}`)].slice(0, 6),
            deterministicIssues: vr.deterministicDefects,
            reviewedAt: new Date().toISOString(),
        },
        short: {
            ...script,
            scenes: timedScenes,
        },
    };

    Logger.info(
        `[DopagakiV9] COMPLETE record=${diary.id} title="${title}" bgm=${bgmStyle}@${bpm} approved=${vr.approved} overall=${vr.scores.overall} ` +
            `prec=${vr.scores.visualPrecision} orig=${vr.scores.originality} audioMs=${record.audio?.totalDurationMs}`,
    );
    return record;
}
