import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { config } from "../../config.js";
import type { AIRequestPriority } from "../../core/ai/AIBackgroundWork.js";
import { OpenAIChatManager } from "../../core/ai/OpenAIChatManager.js";
import { Logger } from "../../utils/Logger.js";
import { renderCanvasCodeToPng, renderUnifiedProgramToPng } from "./DopagakiCanvasSandbox.js";
import type { DopagakiScene, DopagakiThumbnail } from "./DopagakiShortsService.js";

export interface VisualSceneCritique {
    target: string; // "THUMB" | "S1" | "S2" ...
    issue: string;
    concreteFix: string;
}

export interface VisualReviewResult {
    approved: boolean;
    scores: {
        visualPrecision: number;
        originality: number;
        compositionAndSafeZone: number;
        visualVariety: number;
        thumbnailImpact: number;
        overall: number;
    };
    weakTargets: string[];
    critiques: VisualSceneCritique[];
    summary: string;
    contactSheetPath: string;
    contactSheetDataUrl: string;
    thumbPngPath: string | null;
    deterministicDefects: string[];
}

const TILE_W = 240;
const TILE_H = 426;
const LABEL_H = 26;
const PAD = 10;

export function dopagakiThumbFilePath(guildId: string, sourceHash: string): string {
    const safeHash = sourceHash.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(process.cwd(), "Database", "guilds", guildId, "dopagaki-thumbs", `${safeHash}.png`);
}

async function renderTileFromCanvasOrSvg(
    item: { label: string; canvasProgram?: string; sceneIdx?: number; canvasCode?: string; svgArt?: string; cue?: string; isThumb?: boolean },
): Promise<{ tileBuf: Buffer; stdDev: number; edgeRatio: number; error?: string }> {
    const labeledHeader = `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE_W}" height="${LABEL_H}" viewBox="0 0 ${TILE_W} ${LABEL_H}">
      <rect width="${TILE_W}" height="${LABEL_H}" fill="#0f172a"/>
      <text x="10" y="18" font-family="Noto Sans CJK JP" font-weight="900" font-size="14" fill="#f8fafc">${item.label}</text>
    </svg>`;

    let framePng: Buffer | null = null;
    let stdDev = 0;
    let edgeRatio = 0;
    let errMsg: string | undefined;

    if (item.canvasProgram) {
        const res = renderUnifiedProgramToPng(item.canvasProgram, item.isThumb ? "thumb" : (item.sceneIdx ?? 0), {
            t: item.isThumb ? 1.2 : 1.5,
            p: item.isThumb ? 0.5 : 0.65,
            beat: 0.45,
            cue: item.cue || "",
            width: TILE_W,
            height: TILE_H,
            drawSafeZoneGuide: !item.isThumb,
        });
        stdDev = res.visualStdDev;
        edgeRatio = res.edgeRatio;
        if (res.ok && res.pngBuffer) framePng = res.pngBuffer;
        else errMsg = res.error;
    } else if (item.canvasCode) {
        const res = renderCanvasCodeToPng(item.canvasCode, {
            t: item.isThumb ? 1.2 : 1.5,
            p: item.isThumb ? 0.5 : 0.65,
            beat: 0.45,
            cue: item.cue || "",
            width: TILE_W,
            height: TILE_H,
            drawSafeZoneGuide: !item.isThumb,
        });
        stdDev = res.visualStdDev;
        edgeRatio = res.edgeRatio;
        if (res.ok && res.pngBuffer) {
            framePng = res.pngBuffer;
        } else {
            errMsg = res.error;
        }
    } else if (item.svgArt && item.svgArt.includes("<svg")) {
        try {
            const staticSvg = item.svgArt
                .replace(/<animateTransform\b[^>]*\/?>(?:<\/animateTransform>)?/gi, "")
                .replace(/<animate\b[^>]*\/?>(?:<\/animate>)?/gi, "");
            framePng = await sharp(Buffer.from(staticSvg)).resize(TILE_W, TILE_H, { fit: "cover" }).png().toBuffer();
            stdDev = 35;
            edgeRatio = 0.06;
        } catch (e: any) {
            errMsg = e?.message || "svg_render_error";
        }
    }

    if (!framePng) {
        framePng = await sharp({
            create: { width: TILE_W, height: TILE_H, channels: 4, background: { r: 24, g: 24, b: 27, alpha: 1 } },
        })
            .png()
            .toBuffer();
    }

    const headerPng = await sharp(Buffer.from(labeledHeader)).png().toBuffer();
    const tileBuf = await sharp({
        create: { width: TILE_W, height: TILE_H + LABEL_H, channels: 4, background: { r: 15, g: 23, b: 42, alpha: 1 } },
    })
        .composite([
            { input: headerPng, top: 0, left: 0 },
            { input: framePng, top: LABEL_H, left: 0 },
        ])
        .png()
        .toBuffer();

    return { tileBuf, stdDev, edgeRatio, error: errMsg };
}

function extractFirstJson(raw: string): any | null {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : raw;
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
        return JSON.parse(candidate.slice(start, end + 1));
    } catch {
        return null;
    }
}

export async function saveThumbnailPngFromProgram(
    guildId: string,
    sourceHash: string,
    canvasProgram: string,
): Promise<string | null> {
    const res = renderUnifiedProgramToPng(canvasProgram, "thumb", {
        width: 360,
        height: 640,
        drawSafeZoneGuide: false,
    });
    if (!res.ok || !res.pngBuffer) return null;
    const outPath = dopagakiThumbFilePath(guildId, sourceHash);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, res.pngBuffer);
    return outPath;
}

export async function saveThumbnailPngFromCanvas(
    guildId: string,
    sourceHash: string,
    canvasCode: string,
): Promise<string | null> {
    const res = renderCanvasCodeToPng(canvasCode, {
        t: 1.2,
        p: 0.5,
        beat: 0.45,
        width: 360,
        height: 640,
        drawSafeZoneGuide: false,
    });
    if (!res.ok || !res.pngBuffer) return null;
    const outPath = dopagakiThumbFilePath(guildId, sourceHash);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, res.pngBuffer);
    return outPath;
}

export async function runVisualArtCritic(params: {
    guildId: string;
    sourceHash: string;
    round: number;
    title: string;
    artDirection: string;
    concept: string;
    scenes: DopagakiScene[];
    thumbnail: DopagakiThumbnail | null;
    canvasProgram?: string;
    priority?: AIRequestPriority;
}): Promise<VisualReviewResult> {
    const { guildId, sourceHash, round, title, artDirection, concept, scenes, thumbnail, canvasProgram, priority = "background" } = params;

    const deterministicDefects: string[] = [];
    const items: Array<{ label: string; canvasProgram?: string; sceneIdx?: number; canvasCode?: string; svgArt?: string; cue?: string; isThumb?: boolean }> = [];

    let thumbPngPath: string | null = null;
    if (!thumbnail) {
        deterministicDefects.push("THUMB: サムネイルが未作成です");
    } else {
        items.push({
            label: "THUMB",
            canvasProgram,
            canvasCode: thumbnail.canvasCode,
            svgArt: thumbnail.svgArt,
            isThumb: true,
        });
        if (canvasProgram) {
            thumbPngPath = await saveThumbnailPngFromProgram(guildId, sourceHash, canvasProgram);
        } else if (thumbnail.canvasCode) {
            thumbPngPath = await saveThumbnailPngFromCanvas(guildId, sourceHash, thumbnail.canvasCode);
        }
    }

    scenes.forEach((sc, idx) => {
        items.push({
            label: `S${sc.id}`,
            canvasProgram,
            sceneIdx: idx,
            canvasCode: sc.canvasCode,
            svgArt: sc.svgArt,
            cue: sc.narration.slice(0, 14),
            isThumb: false,
        });
    });

    const rendered = await Promise.all(items.map((it) => renderTileFromCanvasOrSvg(it)));
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const r = rendered[i];
        if (r.error) {
            deterministicDefects.push(`${it.label}: 描画エラー（${r.error}）`);
        } else if (r.stdDev < 16 || r.edgeRatio < 0.025) {
            deterministicDefects.push(`${it.label}: 画面の描き込み密度が極端に低いです（stdDev=${r.stdDev}, edge=${r.edgeRatio}）。背景美術・光影・細部ループ・タイポグラフィを圧倒的に増やしてください`);
        }
    }

    // Build high-res labeled Contact Sheet PNG
    const cols = Math.min(4, Math.max(1, items.length));
    const rows = Math.ceil(items.length / cols);
    const cellW = TILE_W + PAD;
    const cellH = TILE_H + LABEL_H + PAD;
    const totalW = cols * cellW + PAD;
    const totalH = rows * cellH + PAD;

    const composites = rendered.map((r, idx) => ({
        input: r.tileBuf,
        left: PAD + (idx % cols) * cellW,
        top: PAD + Math.floor(idx / cols) * cellH,
    }));

    const pngBuffer = await sharp({
        create: { width: totalW, height: totalH, channels: 4, background: { r: 9, g: 11, b: 18, alpha: 1 } },
    })
        .composite(composites)
        .png({ compressionLevel: 8 })
        .toBuffer();

    const dir = path.join(process.cwd(), "Database", "guilds", guildId, "dopagaki-previews");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${sourceHash}_r${round}.png`);
    await fs.writeFile(filePath, pngBuffer);

    const dataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;

    const mgr = new OpenAIChatManager();
    const model = config.pexAi.dotModel || config.pexAi.channelModel || config.pexAi.model;
    const prompt = [
        `あなたは日本のトップアニメ映像監督兼モーションデザイン・アートディレクターです。`,
        `添付画像は、Canvas2Dプログラムで描画された縦型ショート動画「${title}」（アートディレクション: ${artDirection} / コンセプト: ${concept}）のサムネイル(THUMB)と全シーン(S1〜S${scenes.length})を実レンダリングしたコンタクトシートです。`,
        `※S1〜S${scenes.length} の右端・下端の水色破線枠はスマホのUIボタン・チャンネル名が重なる危険領域です。`,
        ``,
        `この実画像をプロのアートディレクターの目で【極めて厳しく】採点・講評してください！お世辞は不要です。`,
        `1. visualPrecision（映像の精密さ・描き込み密度 1〜10）：スカスカな背景や雑な図形は3〜5点！光・立体感・背景美術・キャラクター/オブジェクトの細部・質感がプロ品質なら8〜10点。`,
        `2. originality（独自性・脱テンプレ度 1〜10）：この日記だけのために発明された唯一無二の世界観・色彩・演出になっているか。`,
        `3. compositionAndSafeZone（構図・文字の視認性・UI被り 1〜10）：日本語テキストが枠外に見切れたり潰れたりしていないか、水色破線UI領域に主役や文字が被っていないか。`,
        `4. visualVariety（シーン間のカメラ・構図変化 1〜10）：各シーンでアングル・配色・演出がダイナミックに変化しているか。`,
        `5. thumbnailImpact（THUMBの引き 1〜10）：一覧で思わずタップしたくなるポスター級の完成度か。`,
        ``,
        `必ず以下の純粋なJSONのみを出力してください：`,
        `{`,
        `  "scores": { "visualPrecision": 1-10, "originality": 1-10, "compositionAndSafeZone": 1-10, "visualVariety": 1-10, "thumbnailImpact": 1-10, "overall": 1-10 },`,
        `  "approved": true または false（全項目7.8以上かつ致命的欠陥ゼロの時のみ true）,`,
        `  "weakTargets": ["S2", "THUMB"],`,
        `  "critiques": [ { "target": "S2", "issue": "具体的な視覚的欠陥", "concreteFix": "Canvas2Dコードでどう描き直すべきか具体指示" } ],`,
        `  "summary": "総評（60文字以内）"`,
        `}`,
    ].join("\n");

    let rawText = "";
    for (let criticAttempt = 1; criticAttempt <= 3; criticAttempt++) {
      rawText = "";
      try {
        await mgr.streamResponseText(
            [
                {
                    role: "user",
                    content: [
                        { type: "text", text: prompt },
                        { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
                    ],
                },
            ],
            (d) => {
                if (d.type === "text" && d.text) rawText += d.text;
            },
            {
                model,
                strictModel: true,
                maxTokens: 6144,
                temperature: 1.0,
                reasoningEffort: "xhigh",
                priority,
                requestLabel: "library-dopagaki-vision-critic",
                usageContext: { guildId, purpose: "library-dopagaki-vision-critic" },
            },
        );
        break;
      } catch (err: any) {
        const msg = String(err?.message || err);
        Logger.warn(`[DopagakiVisualCritic] Vision call failed (attempt ${criticAttempt}):`, msg);
        if ((msg.includes("503") || msg.includes("warming up")) && criticAttempt < 3) {
          await new Promise((r) => setTimeout(r, 15000));
          continue;
        }
        break;
      }
    }

    const parsed = extractFirstJson(rawText);
    const clampScore = (v: unknown, fb: number) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(1, Math.min(10, Math.round(n * 10) / 10)) : fb;
    };

    const scores = {
        visualPrecision: clampScore(parsed?.scores?.visualPrecision, deterministicDefects.length > 0 ? 5.0 : 7.5),
        originality: clampScore(parsed?.scores?.originality, 7.5),
        compositionAndSafeZone: clampScore(parsed?.scores?.compositionAndSafeZone, 7.5),
        visualVariety: clampScore(parsed?.scores?.visualVariety, 7.5),
        thumbnailImpact: clampScore(parsed?.scores?.thumbnailImpact, 7.5),
        overall: clampScore(parsed?.scores?.overall, 7.0),
    };
    const minSub = Math.min(
        scores.visualPrecision,
        scores.originality,
        scores.compositionAndSafeZone,
        scores.visualVariety,
        scores.thumbnailImpact,
    );
    const computedOverall = Number(
        (
            (scores.visualPrecision * 1.4 +
                scores.originality * 1.1 +
                scores.compositionAndSafeZone * 1.1 +
                scores.visualVariety * 1.0 +
                scores.thumbnailImpact * 1.0) /
            5.6
        ).toFixed(1),
    );
    scores.overall = Math.min(scores.overall, computedOverall);

    const critiques: VisualSceneCritique[] = Array.isArray(parsed?.critiques)
        ? parsed.critiques
              .map((c: any) => ({
                  target: String(c?.target || "ALL").slice(0, 12),
                  issue: String(c?.issue || "").slice(0, 140),
                  concreteFix: String(c?.concreteFix || "").slice(0, 180),
              }))
              .filter((c: VisualSceneCritique) => c.issue)
              .slice(0, 8)
        : [];

    const weakTargets: string[] = Array.isArray(parsed?.weakTargets)
        ? parsed.weakTargets.map((x: unknown) => String(x)).filter(Boolean).slice(0, 8)
        : critiques.map((c) => c.target);

    const approved =
        deterministicDefects.length === 0 &&
        Boolean(parsed?.approved) &&
        minSub >= 7.5 &&
        scores.overall >= 8.0;

    const summary = String(parsed?.summary || (approved ? "映像精度・独自性ともに合格" : "描き込み・構図の改善が必要")).slice(0, 120);

    Logger.info(
        `[DopagakiVisualCritic] round=${round} approved=${approved} overall=${scores.overall} ` +
            `[prec=${scores.visualPrecision} orig=${scores.originality} comp=${scores.compositionAndSafeZone} var=${scores.visualVariety} thumb=${scores.thumbnailImpact}] ` +
            `defects=${deterministicDefects.length} weak=[${weakTargets.join(",")}] file=${path.basename(filePath)}`,
    );

    return {
        approved,
        scores,
        weakTargets,
        critiques,
        summary,
        contactSheetPath: filePath,
        contactSheetDataUrl: dataUrl,
        thumbPngPath,
        deterministicDefects,
    };
}
