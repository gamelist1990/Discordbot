import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../../config.js";
import { OpenAIChatManager } from "../../core/ai/OpenAIChatManager.js";
import type { AIRequestPriority } from "../../core/ai/AIBackgroundWork.js";
import { Logger } from "../../utils/Logger.js";
import {
    audioFileExists,
    synthesizeDopagakiAudio,
    type NarrationCue,
} from "./DopagakiTtsService.js";

export interface DopagakiDiaryInput {
    id: string;
    guildId: string;
    date: string;
    dateLabel: string;
    title: string;
    content: string;
    channelName: string;
    updatedAt: string;
}

export type CameraMotion =
    | "zoom-in"
    | "zoom-out"
    | "pan-left"
    | "pan-right"
    | "shake"
    | "flash-pop"
    | "tilt-bounce";

export type SceneTransition = "cut" | "flash" | "zoom-punch" | "slide-up" | "glitch";
export type SvgMotion = "float" | "pulse" | "bounce" | "spin-slow" | "wiggle" | "stamp-slam";
export type SpeedLineStyle = "none" | "radial" | "diagonal" | "sparkle";
export type SeType = "don" | "swoosh" | "shakin" | "pop" | "tension" | "laugh";
export type SceneRole = "hook" | "setup" | "twist" | "climax" | "punchline" | "outro";
export type ShortMood = "hype" | "chaos" | "chill" | "comedy" | "mystery" | "wholesome";
export type SceneLayout =
    | "full-canvas"
    | "discord-chat"
    | "split-vs"
    | "news-breaking"
    | "manga-panels"
    | "editorial-quote"
    | "comic-card";

export type VisualTheme =
    | "comic-cream"
    | "variety-yellow"
    | "discord-log"
    | "retro-sky"
    | "film-journal";

export interface DopagakiScene {
    id: number;
    role: SceneRole;
    layout?: SceneLayout;
    voice?: string;
    delivery?: "normal" | "rap" | "musical" | "chorus" | "hype" | "chill" | string;
    rate?: string;
    pitch?: string;
    textPosition?: "top" | "center" | "bottom" | "none";
    subtitleStyle?: "cinema" | "variety" | "manga" | "minimal" | "none";
    chatMessages?: Array<{ author: string; text: string; time?: string; avatarColor?: string }>;
    splitTop?: { label: string; text: string; color: string };
    splitBottom?: { label: string; text: string; color: string };
    vsLabel?: string;
    panels?: Array<{ caption: string; badge?: string; bgColor?: string }>;
    durationMs: number;
    audioStartMs: number;
    audioEndMs: number;
    kicker: string;
    headline: string;
    caption: string;
    narration: string;
    cues: NarrationCue[];
    highlightWord: string;
    onomatopoeia: string;
    stampDanmaku: string[];
    bgStart: string;
    bgEnd: string;
    accentColor: string;
    textColor: string;
    cameraMotion: CameraMotion;
    transition: SceneTransition;
    svgMotion: SvgMotion;
    speedLines: SpeedLineStyle;
    seType: SeType;
    svgArt: string;
    canvasCode?: string;
    visualNote: string;
}

export interface DopagakiThumbnail {
    layoutStyle?: "full-art" | "magazine" | "breaking" | "discord";
    title: string;
    subtitle: string;
    badge: string;
    bgStart: string;
    bgEnd: string;
    accentColor: string;
    svgArt: string;
    canvasCode?: string;
    thumbUrl?: string;
}

export interface DopagakiShortScript {
    concept?: string;
    renderMode?: "canvas-program" | "freeform-studio" | "editorial-v4";
    artDirection?: string;
  canvasProgram?: string;
    title: string;
    hookLine: string;
    mood: ShortMood;
    visualTheme: VisualTheme;
    bgmStyle?: "beatbox-rap" | "musical-show" | "anime-op" | "variety-pop" | "lofi-chill" | "news-tension" | "none";
    bpm: number;
    tags: string[];
    outroTeaser: string;
    thumbnail: DopagakiThumbnail;
    scenes: DopagakiScene[];
}

export interface DopagakiReviewScores {
    hook: number;
    fidelity: number;
    japaneseTempo: number;
    svgVisual: number;
    readability: number;
    overall: number;
}

export interface DopagakiReviewReport {
    scores: DopagakiReviewScores;
    passed: boolean;
    iterations: number;
    selectedIteration: number;
    critiques: string[];
    deterministicIssues: string[];
    reviewedAt: string;
}

export interface DopagakiAudioMeta {
    ready: boolean;
    voice: string;
    totalDurationMs: number;
    url: string | null;
    hasBgm?: boolean;
    bgmStyle?: string;
}

export interface DopagakiShortRecord {
    schemaVersion: number;
    recordId: string;
    guildId: string;
    sourceUpdatedAt: string;
    sourceHash: string;
    generatedAt: string;
    model: string;
    cached?: boolean;
    audio?: DopagakiAudioMeta;
    diaryMeta: {
        title: string;
        date: string;
        dateLabel: string;
        channelName: string;
    };
    review: DopagakiReviewReport;
    short: DopagakiShortScript;
}

export interface DopagakiCatalogEntry {
    recordId: string;
    generatedAt: string;
    title: string;
    hookLine: string;
    mood: ShortMood;
    visualTheme: VisualTheme;
    tags: string[];
    sceneCount: number;
    totalDurationSec: number;
    reviewScore: number;
    reviewPassed: boolean;
    hasAudio: boolean;
    views: number;
    likes: number;
    liked: boolean;
    thumbnail: DopagakiThumbnail;
}

interface CacheFileShape {
    schemaVersion: number;
    entries: Record<string, DopagakiShortRecord>;
}

const SCHEMA_VERSION = 3;
const MAX_REWRITE_ITERATIONS = 2;
const PASS_OVERALL_MIN = 8.0;
const PASS_AXIS_MIN = 7.0;
const GENERATOR_MAX_TOKENS = 12288;
const REVIEWER_MAX_TOKENS = 2048;

const ALLOWED_ROLES = new Set<SceneRole>(["hook", "setup", "twist", "climax", "punchline", "outro"]);
const ALLOWED_MOODS = new Set<ShortMood>(["hype", "chaos", "chill", "comedy", "mystery", "wholesome"]);
const ALLOWED_THEMES = new Set<VisualTheme>([
    "comic-cream",
    "variety-yellow",
    "discord-log",
    "retro-sky",
    "film-journal",
]);
const ALLOWED_CAMERAS = new Set<CameraMotion>(["zoom-in", "zoom-out", "pan-left", "pan-right", "shake", "flash-pop", "tilt-bounce"]);
const ALLOWED_TRANSITIONS = new Set<SceneTransition>(["cut", "flash", "zoom-punch", "slide-up", "glitch"]);
const ALLOWED_SVG_MOTIONS = new Set<SvgMotion>(["float", "pulse", "bounce", "spin-slow", "wiggle", "stamp-slam"]);
const ALLOWED_SPEED_LINES = new Set<SpeedLineStyle>(["none", "radial", "diagonal", "sparkle"]);
const ALLOWED_SE_TYPES = new Set<SeType>(["don", "swoosh", "shakin", "pop", "tension", "laugh"]);

// Tasteful, human-designed Japanese editorial / TV-variety / comic palettes (NO AI dark-purple neon slop)
const THEME_PALETTES: Record<VisualTheme, Array<[string, string, string, string]>> = {
    "comic-cream": [
        ["#faf4e8", "#f3e6ce", "#dc2626", "#18181b"],
        ["#fff8eb", "#f5e9d3", "#2563eb", "#18181b"],
        ["#fdf4e7", "#fae3c6", "#ea580c", "#18181b"],
        ["#f7f3e9", "#eae1cc", "#059669", "#18181b"],
    ],
    "variety-yellow": [
        ["#fffbeb", "#fef08a", "#e11d48", "#18181b"],
        ["#fff7ed", "#fed7aa", "#0284c7", "#18181b"],
        ["#fefce8", "#fde047", "#dc2626", "#18181b"],
        ["#fef3c7", "#fde68a", "#16a34a", "#18181b"],
    ],
    "discord-log": [
        ["#1e2025", "#2b2d31", "#f59e0b", "#f8fafc"],
        ["#202228", "#2d3139", "#10b981", "#f8fafc"],
        ["#1b1d22", "#282b33", "#38bdf8", "#f8fafc"],
        ["#22242a", "#31343d", "#fb7185", "#f8fafc"],
    ],
    "retro-sky": [
        ["#eff6ff", "#dbeafe", "#ea580c", "#0f172a"],
        ["#f0fdf4", "#dcfce7", "#dc2626", "#0f172a"],
        ["#fff7ed", "#ffedd5", "#2563eb", "#0f172a"],
        ["#f0f9ff", "#e0f2fe", "#0d9488", "#0f172a"],
    ],
    "film-journal": [
        ["#f4ede1", "#e7dcc8", "#b91c1c", "#1c1917"],
        ["#f5f0e6", "#e5dac6", "#15803d", "#1c1917"],
        ["#f3ece2", "#e2d5c1", "#b45309", "#1c1917"],
        ["#efe8dc", "#dfd3be", "#1d4ed8", "#1c1917"],
    ],
};

// Strictly Simplified-Chinese-only characters that do NOT appear in standard Japanese
const SIMPLIFIED_CHINESE_RE =
    /[这们为个说对时么过还让给从现经进开问题视频简欢谢错觉应该总结终极场签颜头电车门马鸟鱼龙风书长东乐买卖习乡产亲亿仅优伟传伤伦伪侧侨储兰兴养兽军农冻净凑凭凯击划刘则刚创删剂剧劝办务励劲劳势汇华协单卫厂历厉压厌厕县变叹吓吗听启员响哑哗唤啥啸喷尝嘱严丧临丽举义乌乔乱争亏仑仓仪价众伞佣俩倾偿儿党写凤关发动话语请读认识记试谈谁调课论设许证评词译诗诚详误诺诸谅谐谨谱贝贞负贡财责贤败账货质贪贫购贮贯贰贱贴贵贷贸费贺贼贾贿资赏赔赖赛赞赠赢见观规览]/u;

// Strict SVG allowlist (server-side XSS protection)
const CANONICAL_SVG_TAGS: Record<string, string> = {
    lineargradient: "linearGradient",
    radialgradient: "radialGradient",
    clippath: "clipPath",
    fegaussianblur: "feGaussianBlur",
    fedropshadow: "feDropShadow",
    feoffset: "feOffset",
    feflood: "feFlood",
    fecomposite: "feComposite",
    feblend: "feBlend",
    femerge: "feMerge",
    femergenode: "feMergeNode",
    fecolormatrix: "feColorMatrix",
    animatetransform: "animateTransform",
};
const CANONICAL_SVG_ATTRS: Record<string, string> = {
    viewbox: "viewBox",
    gradientunits: "gradientUnits",
    gradienttransform: "gradientTransform",
    patternunits: "patternUnits",
    patterntransform: "patternTransform",
    stddeviation: "stdDeviation",
    preserveaspectratio: "preserveAspectRatio",
    attributename: "attributeName",
    repeatcount: "repeatCount",
    calcmode: "calcMode",
    keytimes: "keyTimes",
    keysplines: "keySplines",
};
const ALLOWED_SVG_TAGS = new Set([
    "svg",
    "g",
    "path",
    "circle",
    "ellipse",
    "rect",
    "polygon",
    "polyline",
    "line",
    "defs",
    "lineargradient",
    "radialgradient",
    "stop",
    "pattern",
    "clippath",
    "mask",
    "filter",
    "fegaussianblur",
    "fedropshadow",
    "feoffset",
    "feflood",
    "fecomposite",
    "feblend",
    "femerge",
    "femergenode",
    "fecolormatrix",
    "animate",
    "animatetransform",
    "text",
    "tspan",
    "title",
]);

const FORBIDDEN_SVG_BLOCKS_RE =
    /<\s*(script|style|foreignobject|iframe|object|embed|audio|video|use|image|a|link|meta|animatemotion|set)\b[\s\S]*?(?:<\s*\/\s*\1\s*>|\/>)/gi;
const FORBIDDEN_SVG_SELF_RE =
    /<\s*\/?\s*(script|style|foreignobject|iframe|object|embed|audio|video|use|image|a|link|meta|animatemotion|set)\b[^>]*>/gi;

const ALLOWED_SVG_ATTRS = new Set([
    "viewbox",
    "xmlns",
    "width",
    "height",
    "class",
    "id",
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-opacity",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-dasharray",
    "stroke-dashoffset",
    "opacity",
    "transform",
    "d",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "points",
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientunits",
    "gradienttransform",
    "fx",
    "fy",
    "clip-path",
    "mask",
    "text-anchor",
    "dominant-baseline",
    "patternunits", "patterntransform", "filter", "stddeviation", "flood-color", "flood-opacity", "in", "in2", "operator", "mode", "result", "values", "type", "font-family", "paint-order", "writing-mode", "word-spacing", "attributename", "from", "to", "dur", "begin", "repeatcount", "calcmode", "keytimes", "keysplines", "additive",
    "font-size",
    "font-weight",
    "letter-spacing",
    "dx",
    "dy",
    "preserveaspectratio",
]);

const SVG_PRIMITIVE_RE = /<\s*(path|circle|ellipse|rect|polygon|polyline|line)\b/gi;

const inFlightRequests = new Map<string, Promise<DopagakiShortRecord>>();
const guildWriteChains = new Map<string, Promise<void>>();

function computeSourceHash(diary: DopagakiDiaryInput): string {
    return crypto
        .createHash("sha256")
        .update(`${SCHEMA_VERSION}|${diary.id}|${diary.updatedAt}|${diary.title}|${diary.content}`)
        .digest("hex")
        .slice(0, 16);
}

function cacheFilePath(guildId: string): string {
    return path.join(process.cwd(), "Database", "guilds", guildId, "dopagaki-shorts-cache.json");
}

function buildAudioUrl(guildId: string, recordId: string, sourceHash: string): string {
    return `/api/library/${encodeURIComponent(guildId)}/shorts/${encodeURIComponent(recordId)}/audio?v=${encodeURIComponent(sourceHash)}`;
}

async function readGuildCache(guildId: string): Promise<CacheFileShape> {
    const file = cacheFilePath(guildId);
    try {
        const raw = await fs.readFile(file, "utf-8");
        const parsed = JSON.parse(raw) as Partial<CacheFileShape>;
        if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
            return {
                schemaVersion: Number(parsed.schemaVersion) || SCHEMA_VERSION,
                entries: parsed.entries as Record<string, DopagakiShortRecord>,
            };
        }
    } catch {
        // Cache does not exist yet
    }
    return { schemaVersion: SCHEMA_VERSION, entries: {} };
}

export async function saveDopagakiShortRecord(guildId: string, record: DopagakiShortRecord): Promise<void> { await writeGuildCacheEntry(guildId, record); }

async function writeGuildCacheEntry(guildId: string, record: DopagakiShortRecord): Promise<void> {
    const prev = guildWriteChains.get(guildId) ?? Promise.resolve();
    const next = prev
        .catch(() => undefined)
        .then(async () => {
            const file = cacheFilePath(guildId);
            await fs.mkdir(path.dirname(file), { recursive: true });
            const current = await readGuildCache(guildId);
            current.schemaVersion = SCHEMA_VERSION;
            current.entries[record.recordId] = record;
            const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
            await fs.writeFile(tmp, JSON.stringify(current, null, 2), "utf-8");
            await fs.rename(tmp, file);
        });
    guildWriteChains.set(guildId, next);
    await next;
}

function normalizeHexColor(value: unknown, fallback: string): string {
    if (typeof value !== "string") return fallback;
    const trimmed = value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
        const [, r, g, b] = trimmed;
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
    const clean = hex.replace("#", "");
    return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16),
    ];
}

function relativeLuminance(hex: string): number {
    const [r, g, b] = hexToRgb(hex).map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(hexA: string, hexB: string): number {
    const l1 = relativeLuminance(hexA);
    const l2 = relativeLuminance(hexB);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
}

/** Detect overly clichéd dark purple/magenta neon AI-slop backgrounds */
function isAiSlopPurple(hex: string): boolean {
    const [r, g, b] = hexToRgb(hex);
    return r < 95 && g < 55 && b > 65 && b > g + 25;
}

function themeForMood(mood: ShortMood, seed: string): VisualTheme {
    if (mood === "comedy") return "variety-yellow";
    if (mood === "mystery" || mood === "chaos") return "discord-log";
    if (mood === "chill" || mood === "wholesome") return "film-journal";
    const h = crypto.createHash("md5").update(seed).digest()[0];
    return h % 2 === 0 ? "comic-cream" : "retro-sky";
}

function sanitizeAttrValue(attrName: string, rawValue: string, idPrefix: string): string | null {
    const val = rawValue.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    if (!val) return null;
    const lower = val.toLowerCase();
    if (
        lower.includes("javascript:") ||
        lower.includes("vbscript:") ||
        lower.includes("data:") ||
        lower.includes("expression(") ||
        lower.includes("http://") ||
        lower.includes("https://") ||
        lower.includes("//")
    ) {
        return null;
    }

    if (attrName === "attributename") {
        return /^(opacity|transform|x|y|cx|cy|r|rx|ry|width|height|stroke-dashoffset|stroke-opacity|fill-opacity|stdDeviation)$/i.test(val) ? val : null;
    }

    if (attrName === "id") {
        const safeId = val.replace(/[^a-zA-Z0-9_-]/g, "");
        return safeId ? `${idPrefix}_${safeId}` : null;
    }

    if (attrName === "class") {
        const safeClasses = val
            .split(/\s+/)
            .filter((c) => /^(svg-hero|svg-accent|svg-bg|svg-pulse|svg-float|svg-spin|svg-pop|anim-float|anim-pop|anim-slide-l|anim-slide-r|anim-pulse|anim-spin|anim-slide-u|anim-shake|anim-bounce|anim-flicker|anim-sway|anim-zoom-slow|anim-beat)$/.test(c));
        return safeClasses.length ? safeClasses.join(" ") : null;
    }

    if (lower.includes("url(")) {
        const replaced = val.replace(/url\(\s*['"]?#([a-zA-Z0-9_-]+)['"]?\s*\)/gi, (_m, ref) => {
            return `url(#${idPrefix}_${ref})`;
        });
        if (/url\(\s*(?!#)/i.test(replaced)) return null;
        return replaced;
    }

    return val.replace(/["<>]/g, "");
}

export function sanitizeSvgMarkup(
    rawSvg: string,
    idPrefix: string,
    options: { preserveTallViewBox?: boolean } = {},
): { svg: string; primitiveCount: number; strippedUnsafe: boolean; valid: boolean } {
    if (typeof rawSvg !== "string" || !rawSvg.trim()) {
        return { svg: "", primitiveCount: 0, strippedUnsafe: false, valid: false };
    }

    let strippedUnsafe = false;
    let src = rawSvg.trim();

    const svgMatch = src.match(/<svg\b[\s\S]*?<\/svg>/i);
    if (svgMatch) {
        src = svgMatch[0];
    } else {
        return { svg: "", primitiveCount: 0, strippedUnsafe: false, valid: false };
    }

    src = src.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");

    const beforeForbidden = src;
    src = src.replace(FORBIDDEN_SVG_BLOCKS_RE, "");
    src = src.replace(FORBIDDEN_SVG_SELF_RE, "");
    if (src !== beforeForbidden) strippedUnsafe = true;

    const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g;
    const stack: string[] = [];
    let out = "";
    let lastIndex = 0;
    let rootSeen = false;

    for (const match of src.matchAll(tagRe)) {
        const full = match[0];
        const isClosing = match[1] === "/";
        const rawTag = match[2];
        const tagLower = rawTag.toLowerCase();
        const attrChunk = match[3] || "";
        const selfClosing = /\/\s*$/.test(attrChunk);
        const start = match.index ?? 0;

        if (start > lastIndex) {
            const between = src.slice(lastIndex, start);
            const currentParent = stack[stack.length - 1];
            if (currentParent === "text" || currentParent === "tspan" || currentParent === "title") {
                out += between
                    .replace(/&/g, "&amp;")
                    .replace(/</g, "&lt;")
                    .replace(/>/g, "&gt;")
                    .slice(0, 80);
            }
        }
        lastIndex = start + full.length;

        if (!ALLOWED_SVG_TAGS.has(tagLower)) {
            strippedUnsafe = true;
            continue;
        }

        const canonicalTag =
            tagLower === "lineargradient"
                ? "linearGradient"
                : tagLower === "radialgradient"
                  ? "radialGradient"
                  : tagLower === "clippath"
                    ? "clipPath"
                    : tagLower;

        if (isClosing) {
            const idx = stack.lastIndexOf(tagLower);
            if (idx !== -1) {
                while (stack.length > idx) {
                    const popped = stack.pop()!;
                    const popName =
                        popped === "lineargradient"
                            ? "linearGradient"
                            : popped === "radialgradient"
                              ? "radialGradient"
                              : popped === "clippath"
                                ? "clipPath"
                                : popped;
                    out += `</${popName}>`;
                }
            }
            continue;
        }

        if (tagLower === "svg") {
            if (rootSeen) {
                strippedUnsafe = true;
                continue;
            }
            rootSeen = true;
            const vbMatch = attrChunk.match(/viewBox\s*=\s*["']([^"']+)["']/i);
            const isTall = options.preserveTallViewBox && vbMatch && /360\s+640|640/.test(vbMatch[1]);
            const targetVb = isTall ? "0 0 360 640" : "0 0 360 360";
            out += `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${targetVb}" preserveAspectRatio="xMidYMid meet">`;
            if (!selfClosing) stack.push("svg");
            continue;
        }

        if (!rootSeen) continue;

        const cleanAttrs: string[] = [];
        const attrMap = new Map<string, string>();
        const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        for (const am of attrChunk.matchAll(attrRe)) {
            const rawAttr = am[1];
            const attrLower = rawAttr.toLowerCase();
            const rawVal = am[2] ?? am[3] ?? "";
            if (attrLower.startsWith("on") || attrLower === "href" || attrLower === "xlink:href" || attrLower === "style") {
                strippedUnsafe = true;
                continue;
            }
            if (!ALLOWED_SVG_ATTRS.has(attrLower)) continue;
            const safeVal = sanitizeAttrValue(attrLower, rawVal, idPrefix);
            if (safeVal === null) {
                strippedUnsafe = true;
                continue;
            }
            const canonicalAttr =
                attrLower === "viewbox"
                    ? "viewBox"
                    : attrLower === "gradientunits"
                      ? "gradientUnits"
                      : attrLower === "gradienttransform"
                        ? "gradientTransform"
                        : attrLower === "preserveaspectratio"
                          ? "preserveAspectRatio"
                          : attrLower;
            attrMap.set(attrLower, safeVal);
            cleanAttrs.push(`${canonicalAttr}="${safeVal}"`);
        }

        // Strip opaque full-canvas backdrop <rect> so art floats organically on editorial stage
        if (tagLower === "rect") {
            const w = parseFloat(attrMap.get("width") || "0");
            const h = parseFloat(attrMap.get("height") || "0");
            const rx = parseFloat(attrMap.get("rx") || "0");
            const fill = (attrMap.get("fill") || "").toLowerCase();
            if (w >= 310 && h >= 310 && rx < 28 && fill !== "none") {
                continue;
            }
        }

        const attrStr = cleanAttrs.length ? ` ${cleanAttrs.join(" ")}` : "";
        out += `<${canonicalTag}${attrStr}${selfClosing ? "/>" : ">"}`;
        if (!selfClosing) stack.push(tagLower);
    }

    while (stack.length > 0) {
        const popped = stack.pop()!;
        const popName =
            popped === "lineargradient"
                ? "linearGradient"
                : popped === "radialgradient"
                  ? "radialGradient"
                  : popped === "clippath"
                    ? "clipPath"
                    : popped;
        out += `</${popName}>`;
    }

    const primitives = out.match(SVG_PRIMITIVE_RE);
    const primitiveCount = primitives ? primitives.length : 0;
    const valid = rootSeen && out.startsWith("<svg ") && out.endsWith("</svg>") && primitiveCount >= 4;

    return { svg: out, primitiveCount, strippedUnsafe, valid };
}

function buildFallbackSvg(scene: Partial<DopagakiScene>, idPrefix: string, index: number): string {
    const accent = normalizeHexColor(scene.accentColor, "#dc2626");
    const role = scene.role || "setup";
    const gid = `${idPrefix}_fb`;

    if (role === "hook") {
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360" preserveAspectRatio="xMidYMid meet"><g class="svg-bg"><polygon points="180,26 210,122 312,96 244,174 328,238 220,228 194,332 154,234 50,262 122,182 38,116 142,128" fill="#fef08a" stroke="#18181b" stroke-width="6" stroke-linejoin="round"/></g><g class="svg-hero"><rect x="114" y="102" width="132" height="156" rx="20" fill="${accent}" stroke="#18181b" stroke-width="8"/><rect x="166" y="128" width="28" height="72" rx="12" fill="#ffffff" stroke="#18181b" stroke-width="5"/><circle cx="180" cy="226" r="15" fill="#ffffff" stroke="#18181b" stroke-width="5"/></g><g class="svg-accent"><circle cx="76" cy="84" r="13" fill="#ffffff" stroke="#18181b" stroke-width="5"/><path d="M276 76 L296 96 M296 76 L276 96" stroke="#18181b" stroke-width="7" stroke-linecap="round"/></g></svg>`;
    }
    const rot = (index % 3) * 8 - 8;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360" preserveAspectRatio="xMidYMid meet"><g class="svg-bg"><circle cx="180" cy="180" r="126" fill="#ffffff" fill-opacity="0.55" stroke="#18181b" stroke-width="4" stroke-dasharray="12 10"/></g><g class="svg-hero" transform="rotate(${rot} 180 180)"><rect x="74" y="96" width="212" height="150" rx="24" fill="#ffffff" stroke="#18181b" stroke-width="8"/><polygon points="122,244 156,244 108,292" fill="#ffffff" stroke="#18181b" stroke-width="8" stroke-linejoin="round"/><rect x="104" y="128" width="152" height="22" rx="10" fill="${accent}" stroke="#18181b" stroke-width="4"/><rect x="104" y="168" width="112" height="20" rx="10" fill="#fde047" stroke="#18181b" stroke-width="4"/><circle cx="242" cy="178" r="12" fill="#18181b"/></g><g class="svg-accent"><circle cx="294" cy="84" r="15" fill="${accent}" stroke="#18181b" stroke-width="5"/><circle cx="68" cy="272" r="11" fill="#fde047" stroke="#18181b" stroke-width="4"/></g></svg>`;
}

function stripMarkdownTokens(text: string): string {
    return text
        .replace(/[*_`#~>]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function cleanText(val: unknown, maxLen: number, fallback = ""): string {
    if (typeof val !== "string") return fallback;
    const s = stripMarkdownTokens(val);
    if (!s) return fallback;
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function repairJsonString(input: string): string {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (inString) {
            if (escaped) {
                out += ch;
                escaped = false;
            } else if (ch === "\\") {
                out += ch;
                escaped = true;
            } else if (ch === '"') {
                out += ch;
                inString = false;
            } else if (ch === "\n" || ch === "\r" || ch === "\t") {
                out += " ";
            } else {
                out += ch;
            }
        } else {
            if (ch === '"') inString = true;
            out += ch;
        }
    }
    return out.replace(/,\s*([}\]])/g, "$1");
}

function extractJsonObject(raw: string): unknown {
    let text = raw.trim();
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) text = fenced[1].trim();
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace === -1 || lastBrace <= firstBrace) {
        throw new Error(`no_json_object_found (len=${raw.length}, head=${raw.slice(0, 140)})`);
    }
    const candidate = text.slice(firstBrace, lastBrace + 1);
    try {
        return JSON.parse(candidate);
    } catch {
        const repaired = repairJsonString(candidate);
        try {
            return JSON.parse(repaired);
        } catch (err2) {
            throw new Error(
                `${err2 instanceof Error ? err2.message : String(err2)} | len=${candidate.length} | head=${candidate.slice(0, 160)} | tail=${candidate.slice(-140)}`,
            );
        }
    }
}

interface DeterministicCheckResult {
    passed: boolean;
    score: number;
    issues: string[];
    normalized: DopagakiShortScript;
    validSvgCount: number;
}

function normalizeAndValidateScript(
    rawObj: unknown,
    diary: DopagakiDiaryInput,
    idPrefix: string,
): DeterministicCheckResult {
    const issues: string[] = [];
    const obj = (rawObj && typeof rawObj === "object" ? rawObj : {}) as Record<string, unknown>;
    const rawScenes = Array.isArray(obj.scenes) ? obj.scenes : [];

    if (rawScenes.length < 5 || rawScenes.length > 8) {
        issues.push(`シーン数が規定外です（現在 ${rawScenes.length} シーン。5〜8シーンにしてください）`);
    }

    const title = cleanText(obj.title, 36, diary.title.slice(0, 30));
    const hookLine = cleanText(obj.hookLine, 44, title);
    const mood: ShortMood = ALLOWED_MOODS.has(obj.mood as ShortMood) ? (obj.mood as ShortMood) : "comedy";
    const visualTheme: VisualTheme = ALLOWED_THEMES.has(obj.visualTheme as VisualTheme)
        ? (obj.visualTheme as VisualTheme)
        : themeForMood(mood, diary.id);
    const themePalettes = THEME_PALETTES[visualTheme];

    const bpmNum = Number(obj.bpm);
    const bpm = Number.isFinite(bpmNum) ? Math.max(105, Math.min(150, Math.round(bpmNum))) : 124;
    const rawTags = Array.isArray(obj.tags) ? obj.tags : [];
    const tags = rawTags
        .map((t) => cleanText(t, 16, "").replace(/^#/, ""))
        .filter(Boolean)
        .slice(0, 4);
    const outroTeaser = cleanText(obj.outroTeaser, 40, "次の日記ショートへスワイプ！");

    const normalizedScenes: DopagakiScene[] = [];
    let validSvgCount = 0;
    let cursorMs = 0;

    for (let i = 0; i < Math.min(rawScenes.length, 8); i++) {
        const s = (rawScenes[i] && typeof rawScenes[i] === "object" ? rawScenes[i] : {}) as Record<string, unknown>;
        const pal = themePalettes[i % themePalettes.length];
        const rawDur = Number(s.durationMs);
        let durationMs = Number.isFinite(rawDur) ? Math.round(rawDur) : 3400;
        if (durationMs < 2000 || durationMs > 6000) {
            durationMs = Math.max(2200, Math.min(5200, durationMs));
        }

        const defaultRole: SceneRole =
            i === 0 ? "hook" : i === rawScenes.length - 1 ? "outro" : i === rawScenes.length - 2 ? "punchline" : "setup";
        const role: SceneRole = ALLOWED_ROLES.has(s.role as SceneRole) ? (s.role as SceneRole) : defaultRole;

        const rawHeadline = typeof s.headline === "string" ? stripMarkdownTokens(s.headline) : "";
        const rawCaption = typeof s.caption === "string" ? stripMarkdownTokens(s.caption) : "";
        const rawNarration = typeof s.narration === "string" ? stripMarkdownTokens(s.narration) : "";
        if (!rawHeadline) issues.push(`シーン${i + 1}のheadlineが空です`);
        if (rawHeadline.length > 26) issues.push(`シーン${i + 1}のheadlineが長すぎます（${rawHeadline.length}文字 > 26文字）`);
        if (rawCaption.length > 48) issues.push(`シーン${i + 1}のcaptionが長すぎます（${rawCaption.length}文字 > 48文字）`);

        const headline = cleanText(rawHeadline, 26, i === 0 ? title.slice(0, 22) : "事件のつづき");
        const caption = cleanText(rawCaption, 48, "");
        const narration = cleanText(rawNarration, 76, `${headline}。${caption}`);
        const kicker = cleanText(s.kicker, 12, i === 0 ? "速報" : `#${i + 1}`);
        const highlightWord = cleanText(s.highlightWord, 12, "");
        const onomatopoeia = cleanText(s.onomatopoeia, 10, i === 0 ? "ドン!!" : "");
        const visualNote = cleanText(s.visualNote, 60, "");

        const stampDanmaku = Array.isArray(s.stampDanmaku)
            ? s.stampDanmaku.map((x) => cleanText(x, 14, "")).filter(Boolean).slice(0, 3)
            : [];

        // Enforce cohesive non-AI editorial theme palette (replace any clichéd dark-purple AI gradients)
        let bgStart = normalizeHexColor(s.bgStart, pal[0]);
        let bgEnd = normalizeHexColor(s.bgEnd, pal[1]);
        if (isAiSlopPurple(bgStart) || isAiSlopPurple(bgEnd)) {
            bgStart = pal[0];
            bgEnd = pal[1];
        }
        const accentColor = normalizeHexColor(s.accentColor, pal[2]);
        let textColor = normalizeHexColor(s.textColor, pal[3]);

        const c1 = contrastRatio(textColor, bgStart);
        const c2 = contrastRatio(textColor, bgEnd);
        if (Math.min(c1, c2) < 4.5) {
            const darkOk = contrastRatio("#18181b", bgStart) >= 4.5 && contrastRatio("#18181b", bgEnd) >= 4.5;
            const lightOk = contrastRatio("#ffffff", bgStart) >= 4.5 && contrastRatio("#ffffff", bgEnd) >= 4.5;
            if (darkOk) {
                textColor = "#18181b";
            } else if (lightOk) {
                textColor = "#ffffff";
            } else {
                bgStart = pal[0];
                bgEnd = pal[1];
                textColor = pal[3];
            }
        }

        const textBundle = `${kicker} ${headline} ${caption} ${narration} ${highlightWord} ${onomatopoeia} ${stampDanmaku.join(" ")}`;
        const scMatch = textBundle.match(SIMPLIFIED_CHINESE_RE);
        if (scMatch) {
            issues.push(`シーン${i + 1}に簡体字「${scMatch[0]}」が混入しています。自然な日本語のみにしてください`);
        }

        const svgCheck = sanitizeSvgMarkup(typeof s.svgArt === "string" ? s.svgArt : "", `${idPrefix}_s${i}`);
        if (svgCheck.strippedUnsafe) {
            issues.push(`シーン${i + 1}のSVGに禁止タグ/属性が含まれていたため除去しました`);
        }
        let svgArt = svgCheck.svg;
        if (!svgCheck.valid || svgCheck.primitiveCount < 5) {
            issues.push(
                `シーン${i + 1}のSVG絵柄が要素不足または構文不正です（図形要素=${svgCheck.primitiveCount}、5要素以上の豊かなSVGを描画してください）`,
            );
            if (!svgCheck.valid) {
                svgArt = buildFallbackSvg({ role, accentColor, bgEnd }, `${idPrefix}_s${i}`, i);
            }
        } else {
            validSvgCount += 1;
        }

        const audioStartMs = cursorMs;
        const audioEndMs = cursorMs + durationMs;
        cursorMs = audioEndMs;

        normalizedScenes.push({
            id: i + 1,
            role,
            durationMs,
            audioStartMs,
            audioEndMs,
            kicker,
            headline,
            caption,
            narration,
            cues: [{ startMs: audioStartMs, endMs: audioEndMs, text: narration }],
            highlightWord,
            onomatopoeia,
            stampDanmaku,
            bgStart,
            bgEnd,
            accentColor,
            textColor,
            cameraMotion: ALLOWED_CAMERAS.has(s.cameraMotion as CameraMotion)
                ? (s.cameraMotion as CameraMotion)
                : i === 0
                  ? "flash-pop"
                  : "zoom-in",
            transition: ALLOWED_TRANSITIONS.has(s.transition as SceneTransition)
                ? (s.transition as SceneTransition)
                : i === 0
                  ? "flash"
                  : "slide-up",
            svgMotion: ALLOWED_SVG_MOTIONS.has(s.svgMotion as SvgMotion)
                ? (s.svgMotion as SvgMotion)
                : i === 0
                  ? "stamp-slam"
                  : "float",
            speedLines: ALLOWED_SPEED_LINES.has(s.speedLines as SpeedLineStyle)
                ? (s.speedLines as SpeedLineStyle)
                : i === 0
                  ? "radial"
                  : "none",
            seType: ALLOWED_SE_TYPES.has(s.seType as SeType)
                ? (s.seType as SeType)
                : i === 0
                  ? "don"
                  : "swoosh",
            svgArt,
            visualNote,
        });
    }

    const rawThumb = (obj.thumbnail && typeof obj.thumbnail === "object" ? obj.thumbnail : {}) as Record<string, unknown>;
    const firstScene = normalizedScenes[0];
    const thumbPal = themePalettes[0];
    let thumbBgStart = normalizeHexColor(rawThumb.bgStart, firstScene?.bgStart || thumbPal[0]);
    let thumbBgEnd = normalizeHexColor(rawThumb.bgEnd, firstScene?.bgEnd || thumbPal[1]);
    if (isAiSlopPurple(thumbBgStart) || isAiSlopPurple(thumbBgEnd)) {
        thumbBgStart = thumbPal[0];
        thumbBgEnd = thumbPal[1];
    }
    const thumbSvgCheck = sanitizeSvgMarkup(
        typeof rawThumb.svgArt === "string" ? rawThumb.svgArt : "",
        `${idPrefix}_th`,
    );
    const thumbnail: DopagakiThumbnail = {
        title: cleanText(rawThumb.title, 22, title.slice(0, 20)),
        subtitle: cleanText(rawThumb.subtitle, 18, hookLine.slice(0, 16)),
        badge: cleanText(rawThumb.badge, 8, firstScene?.kicker || "速報"),
        bgStart: thumbBgStart,
        bgEnd: thumbBgEnd,
        accentColor: normalizeHexColor(rawThumb.accentColor, firstScene?.accentColor || thumbPal[2]),
        svgArt: thumbSvgCheck.valid
            ? thumbSvgCheck.svg
            : firstScene?.svgArt || buildFallbackSvg({ role: "hook", accentColor: thumbPal[2] }, `${idPrefix}_th`, 0),
    };

    const topSc = `${title} ${hookLine} ${outroTeaser} ${thumbnail.title} ${thumbnail.subtitle} ${thumbnail.badge} ${tags.join(" ")}`.match(
        SIMPLIFIED_CHINESE_RE,
    );
    if (topSc) {
        issues.push(`タイトル/サムネイル/タグに簡体字「${topSc[0]}」が混入しています`);
    }

    const penalty = Math.min(8, issues.length * 1.4);
    const score = Math.max(0, Number((10 - penalty).toFixed(2)));
    const passed = issues.length === 0 && normalizedScenes.length >= 5 && normalizedScenes.length <= 8;

    return {
        passed,
        score,
        issues,
        validSvgCount,
        normalized: {
            title,
            hookLine,
            mood,
            visualTheme,
            bpm,
            tags: tags.length ? tags : [diary.channelName.slice(0, 12) || "日記", "PEX図書館"],
            outroTeaser,
            thumbnail,
            scenes: normalizedScenes,
        },
    };
}

const GENERATOR_SYSTEM_PROMPT = `あなたは日本の人気YouTube Shorts（切り抜き・バラエティ・漫画雑誌・Discord実録まとめ系）の動画ディレクター兼イラストレーターです。
Discordサーバーの「日記」1本を、音声ナレーション付きのテンポ抜群な縦型ショート動画（5〜8シーン）＋引きの強いサムネイルへ変換するJSONを生成します。

【ビジュアル方向の厳守ルール（重要！）】
- 「紫×ネオンピンクのAIっぽいサイバー背景」は絶対禁止！
- 以下の5つのうち、元日記の雰囲気に最も合う人間味あるデザインテーマ（visualTheme）を1つ選び、全シーンの配色を統一すること：
  1. "comic-cream": 週刊漫画誌・コミック風（背景 #faf4e8〜#f3e6ce、文字 #18181b、差し色 #dc2626 / #2563eb / #ea580c）
  2. "variety-yellow": テレビバラエティ・切り抜き風（背景 #fffbeb〜#fef08a、文字 #18181b、差し色 #e11d48 / #0284c7）
  3. "discord-log": 深夜ラジオ・Discord実録風（背景 #1e2025〜#2b2d31、文字 #f8fafc、差し色 #f59e0b / #10b981 / #38bdf8）
  4. "retro-sky": 爽やかマガジン・レトロポップ風（背景 #eff6ff〜#dbeafe、文字 #0f172a、差し色 #ea580c / #2563eb）
  5. "film-journal": カフェ日記・フィルム写真風（背景 #f4ede1〜#e7dcc8、文字 #1c1917、差し色 #b91c1c / #15803d / #b45309）

【ナレーション音声ルール（重要！）】
- 各シーンに必ず音声読み上げ用の "narration" を書くこと（自然な話し言葉の日本語 18〜45文字、句読点・感嘆符でリズムを付ける、記号や絵文字は入れない）。
- 例: 「深夜24時！静かになったVCで、まさかの洗顔料バトルが勃発した！」
- シーン同士が1本の動画として自然につながる語り口にすること（シーン1で引き、中盤で展開＆ツッコミ、終盤でオチ）。

【厳守ルール】
1. 出力は純粋なJSONオブジェクトのみ（前置き・解説・コードフェンス禁止）。
2. 自然な日本語のみ使用。簡体字（中国語簡体字）の混入は絶対禁止。
3. 元日記の事実・登場人物名・具体的な出来事・セリフを忠実に拾い、捏造しない。
4. 構成は必ず 5〜8 シーン。
5. 文字量ルール:
   - title: 28文字以内 / headline: 22文字以内 / caption: 40文字以内 / kicker: 10文字以内 / onomatopoeia: 8文字以内
   - thumbnail.title: 18文字以内（サムネで一発で内容が伝わる強い見出し） / thumbnail.subtitle: 14文字以内 / thumbnail.badge: 8文字以内
6. 【SVGイラスト設計ルール】
   - thumbnail.svgArt および全シーンの svgArt は元日記の具体的なモチーフ（洗顔料ボトルと泡、深夜時計、マイクラのブロック、焼肉の網と肉、Discordのチャット吹き出し、スマホ画面、ゲームコントローラー、驚く人シルエット等）を日本のフラットイラスト・コミック調（太めの黒インク輪郭 stroke='#18181b' stroke-width='6'＋温かみあるフラット塗り）で描くこと！
   - 必ず <svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 360 360'> で書き、path / circle / ellipse / rect / polygon / polyline / line を合計 7〜16 要素組み合わせて立体感やディテールをしっかり表現すること（ただの四角や丸1個だけは不可）。
   - 背景は完全透過にすること！360x360全面を塗りつぶす四角い背景 <rect> は絶対に入れないこと！
   - 【JSON破損防止】svgArt内の属性値は必ずシングルクォート（'...'）を使い、svgArt内にダブルクォート " や改行を一切入れないこと！
   - 動きを付けるため <g class='svg-bg'>（背面の装飾や効果）、<g class='svg-hero'>（主役イラスト）、<g class='svg-accent'>（キラメキ・汗・集中マーク等の小物）で必ずグループ分けすること。
   - 禁止要素: <script>, <style>, <foreignObject>, <use>, <image>, <iframe>, on*属性, 外部URL。

【出力JSONスキーマ】
{
  "title": "string",
  "hookLine": "string",
  "mood": "hype|chaos|chill|comedy|mystery|wholesome",
  "visualTheme": "comic-cream|variety-yellow|discord-log|retro-sky|film-journal",
  "bpm": 124,
  "tags": ["タグ1", "タグ2"],
  "outroTeaser": "string",
  "thumbnail": {
    "title": "サムネ見出し",
    "subtitle": "短い補足",
    "badge": "深夜事件",
    "bgStart": "#faf4e8",
    "bgEnd": "#f3e6ce",
    "accentColor": "#dc2626",
    "svgArt": "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 360 360'><g class='svg-bg'>...</g><g class='svg-hero'>...</g><g class='svg-accent'>...</g></svg>"
  },
  "scenes": [
    {
      "id": 1,
      "role": "hook|setup|twist|climax|punchline|outro",
      "durationMs": 3200,
      "kicker": "速報",
      "headline": "見出しテキスト",
      "caption": "補足テロップ",
      "narration": "音声で読み上げる自然なナレーション台詞",
      "highlightWord": "強調語",
      "onomatopoeia": "ドン!!",
      "stampDanmaku": ["まじかw", "展開はや"],
      "bgStart": "#faf4e8",
      "bgEnd": "#f3e6ce",
      "accentColor": "#dc2626",
      "textColor": "#18181b",
      "cameraMotion": "zoom-in|zoom-out|pan-left|pan-right|shake|flash-pop|tilt-bounce",
      "transition": "cut|flash|zoom-punch|slide-up|glitch",
      "svgMotion": "float|pulse|bounce|spin-slow|wiggle|stamp-slam",
      "speedLines": "none|radial|diagonal|sparkle",
      "seType": "don|swoosh|shakin|pop|tension|laugh",
      "visualNote": "描いたSVGイラストの説明",
      "svgArt": "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 360 360'><g class='svg-bg'>...</g><g class='svg-hero'>...</g><g class='svg-accent'>...</g></svg>"
    }
  ]
}`;

const REVIEWER_SYSTEM_PROMPT = `あなたは日本のYouTube Shorts品質管理プロデューサー（自動レビュアー）です。
元の日記本文と、生成されたナレーション付きショート動画台本＋サムネイル＋SVGイラスト案を厳しく採点し、具体的な改善指示をJSONのみで返してください。

【評価軸（各1〜10の整数）】
1. hook: サムネイル見出しと冒頭シーン(0〜2秒)のフック強度・思わず見たくなる引きがあるか
2. fidelity: 元日記の固有名詞・出来事・発言に忠実で捏造がないか
3. japaneseTempo: ナレーション台詞・テロップが自然な日本語（簡体字ゼロ）で、音声動画として気持ちいいテンポか
4. svgVisual: AIっぽくない人間味ある配色テーマと、元日記の具体モチーフを描いた豊かなSVGイラストになっているか
5. readability: テロップの文字量・視認性・配色コントラストが良いか

【出力JSONスキーマ（純粋なJSONのみ出力）】
{
  "scores": {
    "hook": 8,
    "fidelity": 9,
    "japaneseTempo": 8,
    "svgVisual": 8,
    "readability": 9
  },
  "pass": true,
  "critiques": ["具体的な改善点1（文字列内では半角ダブルクォートを使わず必ず「」を使うこと）"]
}`;

function buildDiaryPromptPayload(diary: DopagakiDiaryInput): string {
    const trimmedContent = diary.content.length > 2600 ? `${diary.content.slice(0, 2600)}\n…(以下略)` : diary.content;
    return [
        `【元日記データ】`,
        `- チャンネル: #${diary.channelName || "一般"}`,
        `- 日付: ${diary.date} (${diary.dateLabel})`,
        `- タイトル: ${diary.title}`,
        `- 本文:\n${trimmedContent}`,
    ].join("\n");
}

async function callQwenJson(
    messages: Array<{ role: "system" | "user"; content: string }>,
    options: {
        guildId: string;
        priority: AIRequestPriority;
        requestLabel: string;
        maxTokens: number;
        temperature: number;
    },
): Promise<string> {
    const manager = new OpenAIChatManager();
    const model = config.pexAi.dotModel || config.pexAi.channelModel || config.pexAi.model;
    return await manager.generateText(messages, {
        model,
        strictModel: true,
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        reasoningEffort: "none",
        responseJsonFormat: true,
        chatTemplateKwargs: { enable_thinking: false },
        disableTools: true,
        priority: options.priority,
        requestLabel: options.requestLabel,
        usageContext: { guildId: options.guildId, purpose: "library-dopagaki-shorts" },
    });
}

async function runQwenReview(
    diary: DopagakiDiaryInput,
    script: DopagakiShortScript,
    det: DeterministicCheckResult,
    priority: AIRequestPriority,
): Promise<{ scores: DopagakiReviewScores; pass: boolean; critiques: string[] }> {
    const sceneDigest = script.scenes.map((s) => {
        const primCount = (s.svgArt.match(SVG_PRIMITIVE_RE) || []).length;
        return {
            id: s.id,
            role: s.role,
            kicker: s.kicker,
            headline: s.headline,
            caption: s.caption,
            narration: s.narration,
            colors: [s.bgStart, s.bgEnd, s.accentColor, s.textColor],
            visualNote: s.visualNote,
            svgPrimitiveCount: primCount,
            svgPreview: s.svgArt.slice(0, 360),
        };
    });

    const userPrompt = [
        buildDiaryPromptPayload(diary),
        "",
        `【ルール検査結果】passed=${det.passed}, issues=${JSON.stringify(det.issues)}`,
        "",
        `【生成されたショート台本】`,
        JSON.stringify(
            {
                title: script.title,
                hookLine: script.hookLine,
                mood: script.mood,
                visualTheme: script.visualTheme,
                thumbnail: {
                    title: script.thumbnail.title,
                    subtitle: script.thumbnail.subtitle,
                    badge: script.thumbnail.badge,
                    svgPrimitiveCount: (script.thumbnail.svgArt.match(SVG_PRIMITIVE_RE) || []).length,
                },
                outroTeaser: script.outroTeaser,
                scenes: sceneDigest,
            },
            null,
            2,
        ),
    ].join("\n");

    try {
        const raw = await callQwenJson(
            [
                { role: "system", content: REVIEWER_SYSTEM_PROMPT },
                { role: "user", content: userPrompt },
            ],
            {
                guildId: diary.guildId,
                priority,
                requestLabel: "library-dopagaki-review",
                maxTokens: REVIEWER_MAX_TOKENS,
                temperature: 1.0,
            },
        );
        let parsed: Record<string, unknown>;
        try {
            parsed = extractJsonObject(raw) as Record<string, unknown>;
        } catch {
            const numOf = (key: string): number | undefined => {
                const m = raw.match(new RegExp(`"${key}"\\s*:\\s*(\\d+(?:\\.\\d+)?)`, "i"));
                return m ? Number(m[1]) : undefined;
            };
            const extractedScores = {
                hook: numOf("hook"),
                fidelity: numOf("fidelity"),
                japaneseTempo: numOf("japaneseTempo"),
                svgVisual: numOf("svgVisual"),
                readability: numOf("readability"),
            };
            if (Object.values(extractedScores).every((v) => v === undefined)) {
                throw new Error("reviewer_unparseable");
            }
            const critSection = raw.match(/"critiques"\s*:\s*\[([\s\S]*?)\]/i)?.[1] ?? "";
            const extractedCrits = critSection
                .split(/\n/)
                .map((l) => l.replace(/^\s*"|"?\s*,?\s*$/g, "").trim())
                .filter((l) => l.length >= 6)
                .slice(0, 6);
            parsed = { scores: extractedScores, critiques: extractedCrits };
        }
        const sc = (parsed.scores && typeof parsed.scores === "object" ? parsed.scores : {}) as Record<string, unknown>;
        const clampScore = (v: unknown, fb: number) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.max(1, Math.min(10, Math.round(n * 10) / 10)) : fb;
        };
        const hook = clampScore(sc.hook, 7);
        const fidelity = clampScore(sc.fidelity, 7);
        const japaneseTempo = clampScore(sc.japaneseTempo, 7);
        const svgVisual = clampScore(sc.svgVisual, 7);
        const readability = clampScore(sc.readability, 8);
        const overall = Number(((hook + fidelity + japaneseTempo + svgVisual + readability) / 5).toFixed(2));
        const critiques = Array.isArray(parsed.critiques)
            ? parsed.critiques.map((c) => cleanText(c, 160, "")).filter(Boolean).slice(0, 6)
            : [];
        const minAxis = Math.min(hook, fidelity, japaneseTempo, svgVisual, readability);
        const pass = det.passed && overall >= PASS_OVERALL_MIN && minAxis >= PASS_AXIS_MIN;

        return {
            scores: { hook, fidelity, japaneseTempo, svgVisual, readability, overall },
            pass,
            critiques,
        };
    } catch (err) {
        Logger.warn("[DopagakiShorts] Reviewer JSON parse failed, using deterministic fallback score:", err);
        const base = det.passed ? 8.0 : Math.max(4.5, det.score);
        return {
            scores: {
                hook: base,
                fidelity: base,
                japaneseTempo: base,
                svgVisual: det.validSvgCount >= script.scenes.length ? base : Math.max(4, base - 2),
                readability: base,
                overall: base,
            },
            pass: det.passed,
            critiques: det.issues.slice(0, 4),
        };
    }
}

async function attachSynthesizedAudio(record: DopagakiShortRecord): Promise<DopagakiShortRecord> {
    const tts = await synthesizeDopagakiAudio(
        record.guildId,
        record.sourceHash,
        record.short.mood,
        record.short.scenes.map((s) => ({
            id: s.id,
            narration: s.narration || `${s.headline}。${s.caption}`,
            headline: s.headline,
            caption: s.caption,
            voice: s.voice,
            rate: s.rate,
            pitch: s.pitch,
        })),
    );
    if (!tts) {
        return {
            ...record,
            audio: {
                ready: false,
                voice: "",
                totalDurationMs: record.short.scenes.reduce((a, s) => a + s.durationMs, 0),
                url: null,
            },
        };
    }

    const timingById = new Map(tts.scenes.map((t) => [t.id, t]));
    const updatedScenes = record.short.scenes.map((sc) => {
        const t = timingById.get(sc.id);
        if (!t) return sc;
        return {
            ...sc,
            durationMs: t.durationMs,
            audioStartMs: t.audioStartMs,
            audioEndMs: t.audioEndMs,
            cues: t.cues,
        };
    });

    return {
        ...record,
        audio: {
            ready: true,
            voice: tts.voice,
            totalDurationMs: tts.totalDurationMs,
            url: buildAudioUrl(record.guildId, record.recordId, record.sourceHash),
        },
        short: {
            ...record.short,
            scenes: updatedScenes,
        },
    };
}

function buildEmergencyFallbackShort(diary: DopagakiDiaryInput, idPrefix: string): DopagakiShortScript {
    const plain = diary.content
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/[*_`~>]/g, "")
        .replace(/\n+/g, " ")
        .trim();
    const chunks = plain
        .split(/[。！？\n]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 6);

    const pal = THEME_PALETTES["comic-cream"];
    const roles: SceneRole[] = ["hook", "setup", "twist", "climax", "outro"];
    let cursor = 0;

    const scenes: DopagakiScene[] = roles.map((role, i) => {
        const p = pal[i % pal.length];
        const rawLine = chunks[i] || diary.title;
        const headline = i === 0 ? cleanText(diary.title, 22, "今日の事件まとめ") : cleanText(rawLine, 22, "つづきがヤバい");
        const caption = cleanText(chunks[i] || plain.slice(i * 35, (i + 1) * 35), 40, `${diary.dateLabel} #${diary.channelName}`);
        const narration = cleanText(rawLine, 54, `${headline}。${caption}`);
        const dur = i === 0 ? 3000 : 3600;
        const start = cursor;
        cursor += dur;
        return {
            id: i + 1,
            role,
            durationMs: dur,
            audioStartMs: start,
            audioEndMs: cursor,
            kicker: i === 0 ? "速報" : i === 4 ? "まとめ" : `#${diary.channelName.slice(0, 8)}`,
            headline,
            caption,
            narration,
            cues: [{ startMs: start, endMs: cursor, text: narration }],
            highlightWord: headline.slice(0, 6),
            onomatopoeia: i === 0 ? "ドン!!" : i === 2 ? "マジ!?" : "",
            stampDanmaku: i === 0 ? ["なにこれw", "必見"] : ["なるほど", "草"],
            bgStart: p[0],
            bgEnd: p[1],
            accentColor: p[2],
            textColor: p[3],
            cameraMotion: i === 0 ? "flash-pop" : "zoom-in",
            transition: i === 0 ? "flash" : "slide-up",
            svgMotion: i === 0 ? "stamp-slam" : "float",
            speedLines: i === 0 ? "radial" : "none",
            seType: i === 0 ? "don" : "swoosh",
            svgArt: buildFallbackSvg({ role, accentColor: p[2], bgEnd: p[1] }, `${idPrefix}_em${i}`, i),
            visualNote: "コミック風イラスト",
        };
    });

    return {
        title: cleanText(diary.title, 28, "サーバー日記ショート"),
        hookLine: cleanText(diary.title, 36, "本日のハイライト"),
        mood: "comedy",
        visualTheme: "comic-cream",
        bpm: 124,
        tags: [diary.channelName.slice(0, 12) || "日記", "PEX図書館"],
        outroTeaser: "次の日記ショートへスワイプ！",
        thumbnail: {
            title: cleanText(diary.title, 18, "サーバー日記"),
            subtitle: `${diary.dateLabel} #${diary.channelName.slice(0, 10)}`,
            badge: "速報",
            bgStart: pal[0][0],
            bgEnd: pal[0][1],
            accentColor: pal[0][2],
            svgArt: scenes[0].svgArt,
        },
        scenes,
    };
}

async function generateAndReviewShort(
    diary: DopagakiDiaryInput,
    sourceHash: string,
    priority: AIRequestPriority,
): Promise<DopagakiShortRecord> {
    const model = config.pexAi.dotModel || config.pexAi.channelModel || config.pexAi.model;
    const idPrefix = `ds_${sourceHash.slice(0, 8)}`;
    const diaryPayload = buildDiaryPromptPayload(diary);

    interface EvaluatedCandidate {
        iteration: number;
        script: DopagakiShortScript;
        det: DeterministicCheckResult;
        review: { scores: DopagakiReviewScores; pass: boolean; critiques: string[] };
        compositeScore: number;
    }

    let best: EvaluatedCandidate | null = null;
    let previousFeedback = "";
    let previousDraftSummary = "";
    let totalIterations = 0;

    for (let iter = 0; iter <= MAX_REWRITE_ITERATIONS; iter++) {
        totalIterations = iter + 1;
        const userPrompt =
            iter === 0
                ? `${diaryPayload}\n\nこの日記を、音声ナレーション付きでテンポ抜群のYouTube Shorts風JSON＋サムネイル＋人間味あるコミック/バラエティ調SVGイラストへ変換してください。紫ネオン背景は禁止、svgArt内の属性は必ずシングルクォート('...')を使ってください。`
                : [
                      diaryPayload,
                      "",
                      `【前回案(試行${iter})への品質レビュー指摘 — 必ずすべて改善して作り直してください】`,
                      previousFeedback,
                      "",
                      previousDraftSummary ? `【前回案の要点】\n${previousDraftSummary}` : "",
                      "",
                      "上記指摘を完全に解消し、サムネイル見出し・自然な音声ナレーション台詞・冒頭フック・元日記への忠実度・自然な日本語（簡体字ゼロ）・人間味あるデザインテーマと豊かなSVGイラスト（7〜16要素、属性はシングルクォート）を満たした完全版JSONのみを出力してください。",
                  ].join("\n");

        try {
            const raw = await callQwenJson(
                [
                    { role: "system", content: GENERATOR_SYSTEM_PROMPT },
                    { role: "user", content: userPrompt },
                ],
                {
                    guildId: diary.guildId,
                    priority,
                    requestLabel: iter === 0 ? "library-dopagaki-gen" : `library-dopagaki-refine-${iter}`,
                    maxTokens: GENERATOR_MAX_TOKENS,
                    temperature: 1.0,
                },
            );

            const parsed = extractJsonObject(raw);
            const det = normalizeAndValidateScript(parsed, diary, `${idPrefix}_i${iter}`);
            const review = await runQwenReview(diary, det.normalized, det, priority);

            const compositeScore = Number(
                (review.scores.overall * 0.7 + det.score * 0.3 + (det.passed ? 1.0 : 0)).toFixed(3),
            );

            Logger.info(
                `[DopagakiShorts] guild=${diary.guildId} record=${diary.id} iter=${iter + 1}/${MAX_REWRITE_ITERATIONS + 1} ` +
                    `theme=${det.normalized.visualTheme} detPassed=${det.passed} detIssues=${det.issues.length} validSvg=${det.validSvgCount}/${det.normalized.scenes.length} ` +
                    `scores={hook:${review.scores.hook},fid:${review.scores.fidelity},jp:${review.scores.japaneseTempo},svg:${review.scores.svgVisual},read:${review.scores.readability},overall:${review.scores.overall}} ` +
                    `pass=${review.pass}`,
            );

            const candidate: EvaluatedCandidate = {
                iteration: iter + 1,
                script: det.normalized,
                det,
                review,
                compositeScore,
            };

            if (!best || candidate.compositeScore > best.compositeScore) {
                best = candidate;
            }

            if (review.pass) {
                break;
            }

            const allIssues = [...det.issues, ...review.critiques];
            previousFeedback = allIssues.length
                ? allIssues.map((x, idx) => `${idx + 1}. ${x}`).join("\n")
                : "より引きの強いサムネイル・自然な音声ナレーション・日記モチーフを反映した豊かなSVGイラストへ改善してください。";
            previousDraftSummary = JSON.stringify({
                title: det.normalized.title,
                visualTheme: det.normalized.visualTheme,
                thumbnailTitle: det.normalized.thumbnail.title,
                scenes: det.normalized.scenes.map((s) => ({
                    id: s.id,
                    role: s.role,
                    headline: s.headline,
                    narration: s.narration,
                    visualNote: s.visualNote,
                })),
            });
        } catch (err) {
            Logger.warn(
                `[DopagakiShorts] guild=${diary.guildId} record=${diary.id} iter=${iter + 1} failed:`,
                err instanceof Error ? err.message : err,
            );
            previousFeedback =
                "前回の出力はJSON構文エラーでした。必ず厳密なJSONオブジェクトのみを出力し、svgArt内の属性には必ずシングルクォート('...')を使ってください。";
        }
    }

    const baseRecord: DopagakiShortRecord = !best
        ? {
              schemaVersion: SCHEMA_VERSION,
              recordId: diary.id,
              guildId: diary.guildId,
              sourceUpdatedAt: diary.updatedAt,
              sourceHash,
              generatedAt: new Date().toISOString(),
              model,
              diaryMeta: {
                  title: diary.title,
                  date: diary.date,
                  dateLabel: diary.dateLabel,
                  channelName: diary.channelName,
              },
              review: {
                  scores: { hook: 6, fidelity: 6, japaneseTempo: 7, svgVisual: 6, readability: 8, overall: 6.6 },
                  passed: false,
                  iterations: totalIterations,
                  selectedIteration: 0,
                  critiques: ["AI生成のJSON解析に失敗したためフォールバック構成を使用しました"],
                  deterministicIssues: ["fallback_used"],
                  reviewedAt: new Date().toISOString(),
              },
              short: buildEmergencyFallbackShort(diary, idPrefix),
          }
        : {
              schemaVersion: SCHEMA_VERSION,
              recordId: diary.id,
              guildId: diary.guildId,
              sourceUpdatedAt: diary.updatedAt,
              sourceHash,
              generatedAt: new Date().toISOString(),
              model,
              diaryMeta: {
                  title: diary.title,
                  date: diary.date,
                  dateLabel: diary.dateLabel,
                  channelName: diary.channelName,
              },
              review: {
                  scores: best.review.scores,
                  passed: best.review.pass,
                  iterations: totalIterations,
                  selectedIteration: best.iteration,
                  critiques: best.review.critiques,
                  deterministicIssues: best.det.issues,
                  reviewedAt: new Date().toISOString(),
              },
              short: best.script,
          };

    // Synthesize real Japanese neural TTS voice & attach exact per-scene audio timings + subtitle cues!
    const finalRecord = await attachSynthesizedAudio(baseRecord);
    await writeGuildCacheEntry(diary.guildId, finalRecord);
    Logger.info(
        `[DopagakiShorts] Cached guild=${diary.guildId} record=${diary.id} theme=${finalRecord.short.visualTheme} ` +
            `audioReady=${Boolean(finalRecord.audio?.ready)} totalMs=${finalRecord.audio?.totalDurationMs ?? 0} ` +
            `overall=${finalRecord.review.scores.overall} scenes=${finalRecord.short.scenes.length}`,
    );
    return finalRecord;
}

export async function resolveDopagakiAudioFile(
    guildId: string,
    recordId: string,
): Promise<string | null> {
    const cache = await readGuildCache(guildId);
    const hit = cache.entries[recordId];
    if (!hit) return null;
    const existing = await audioFileExists(guildId, hit.sourceHash);
    if (existing) return existing;
    const withAudio = await attachSynthesizedAudio(hit);
    if (withAudio.audio?.ready) {
        await writeGuildCacheEntry(guildId, withAudio);
        return await audioFileExists(guildId, hit.sourceHash);
    }
    return null;
}

export async function getDopagakiCatalogForGuild(
    guildId: string,
    allowedRecordIds?: Set<string>,
    userId?: string,
): Promise<Record<string, DopagakiCatalogEntry>> {
    const cache = await readGuildCache(guildId);
    const statsData = await readGuildStats(guildId);
    const out: Record<string, DopagakiCatalogEntry> = {};
    for (const [recordId, rec] of Object.entries(cache.entries)) {
        if (allowedRecordIds && !allowedRecordIds.has(recordId)) continue;
        if (!rec?.short?.scenes?.length) continue;
        const first = rec.short.scenes[0];
        const totalDurationSec = Number(
            (
                (rec.audio?.totalDurationMs ||
                    rec.short.scenes.reduce((acc, s) => acc + (s.durationMs || 3500), 0)) / 1000
            ).toFixed(1),
        );
        const visualTheme: VisualTheme = ALLOWED_THEMES.has(rec.short.visualTheme)
            ? rec.short.visualTheme
            : themeForMood(rec.short.mood, recordId);
        const thumb: DopagakiThumbnail = rec.short.thumbnail?.svgArt
            ? rec.short.thumbnail
            : {
                  title: rec.short.title.slice(0, 22),
                  subtitle: rec.short.hookLine.slice(0, 16),
                  badge: first?.kicker || "速報",
                  bgStart: first?.bgStart || "#faf4e8",
                  bgEnd: first?.bgEnd || "#f3e6ce",
                  accentColor: first?.accentColor || "#dc2626",
                  svgArt: first?.svgArt || "",
              };
        out[recordId] = {
            recordId,
            generatedAt: rec.generatedAt,
            title: rec.short.title,
            hookLine: rec.short.hookLine,
            mood: rec.short.mood,
            visualTheme,
            tags: rec.short.tags || [],
            sceneCount: rec.short.scenes.length,
            totalDurationSec,
            reviewScore: rec.review?.scores?.overall ?? 8.0,
            reviewPassed: Boolean(rec.review?.passed),
            hasAudio: Boolean(rec.audio?.ready),
            views: Number(statsData.entries[recordId]?.views) || 0,
            likes: Array.isArray(statsData.entries[recordId]?.likedBy) ? statsData.entries[recordId].likedBy.length : 0,
            liked: Boolean(userId && Array.isArray(statsData.entries[recordId]?.likedBy) && statsData.entries[recordId].likedBy.includes(userId)),
            thumbnail: thumb,
        };
    }
    return out;
}


export interface DopagakiShortStats {
    views: number;
    likes: number;
    liked: boolean;
}

interface StatsFileShape {
    entries: Record<string, { views: number; likedBy: string[] }>;
}

const statsWriteChains = new Map<string, Promise<void>>();

function statsFilePath(guildId: string): string {
    return path.join(process.cwd(), "Database", "guilds", guildId, "dopagaki-shorts-stats.json");
}

async function readGuildStats(guildId: string): Promise<StatsFileShape> {
    try {
        const raw = await fs.readFile(statsFilePath(guildId), "utf-8");
        const parsed = JSON.parse(raw) as Partial<StatsFileShape>;
        if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
            return { entries: parsed.entries as Record<string, { views: number; likedBy: string[] }> };
        }
    } catch {
        // Stats file not created yet
    }
    return { entries: {} };
}

async function mutateGuildStats<T>(
    guildId: string,
    mutator: (data: StatsFileShape) => T,
): Promise<T> {
    const prev = statsWriteChains.get(guildId) ?? Promise.resolve();
    let result!: T;
    const next = prev
        .catch(() => undefined)
        .then(async () => {
            const file = statsFilePath(guildId);
            await fs.mkdir(path.dirname(file), { recursive: true });
            const data = await readGuildStats(guildId);
            result = mutator(data);
            const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
            await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf-8");
            await fs.rename(tmp, file);
        });
    statsWriteChains.set(guildId, next);
    await next;
    return result;
}

export async function getDopagakiStatsForRecord(
    guildId: string,
    recordId: string,
    userId?: string,
): Promise<DopagakiShortStats> {
    const data = await readGuildStats(guildId);
    const entry = data.entries[recordId];
    const likedBy = Array.isArray(entry?.likedBy) ? entry.likedBy : [];
    return {
        views: Number(entry?.views) || 0,
        likes: likedBy.length,
        liked: Boolean(userId && likedBy.includes(userId)),
    };
}

export async function recordDopagakiView(
    guildId: string,
    recordId: string,
    userId?: string,
): Promise<DopagakiShortStats> {
    return await mutateGuildStats(guildId, (data) => {
        const cur = data.entries[recordId] || { views: 0, likedBy: [] };
        cur.views = (Number(cur.views) || 0) + 1;
        if (!Array.isArray(cur.likedBy)) cur.likedBy = [];
        data.entries[recordId] = cur;
        return {
            views: cur.views,
            likes: cur.likedBy.length,
            liked: Boolean(userId && cur.likedBy.includes(userId)),
        };
    });
}

export async function toggleDopagakiLike(
    guildId: string,
    recordId: string,
    userId: string,
): Promise<DopagakiShortStats> {
    return await mutateGuildStats(guildId, (data) => {
        const cur = data.entries[recordId] || { views: 0, likedBy: [] };
        const set = new Set(Array.isArray(cur.likedBy) ? cur.likedBy : []);
        if (set.has(userId)) set.delete(userId);
        else set.add(userId);
        cur.likedBy = Array.from(set);
        data.entries[recordId] = cur;
        return {
            views: Number(cur.views) || 0,
            likes: cur.likedBy.length,
            liked: set.has(userId),
        };
    });
}

/** Upgrade legacy v1/v2 cached short to non-AI editorial theme + neural TTS without hitting Qwen */
function upgradeLegacyThemeInPlace(rec: DopagakiShortRecord): DopagakiShortRecord {
    const theme: VisualTheme = ALLOWED_THEMES.has(rec.short.visualTheme)
        ? rec.short.visualTheme
        : themeForMood(rec.short.mood || "comedy", rec.recordId);
    const palList = THEME_PALETTES[theme];
    const scenes = rec.short.scenes.map((sc, i) => {
        const p = palList[i % palList.length];
        const bgNeedsFix = !sc.bgStart || isAiSlopPurple(sc.bgStart) || isAiSlopPurple(sc.bgEnd) || !ALLOWED_THEMES.has(rec.short.visualTheme);
        const svgCleaned = sanitizeSvgMarkup(sc.svgArt || "", `up_${rec.sourceHash.slice(0, 6)}_s${i}`);
        return {
            ...sc,
            narration: sc.narration?.trim() || `${sc.headline}。${sc.caption}`,
            bgStart: bgNeedsFix ? p[0] : sc.bgStart,
            bgEnd: bgNeedsFix ? p[1] : sc.bgEnd,
            accentColor: bgNeedsFix ? p[2] : sc.accentColor,
            textColor: bgNeedsFix ? p[3] : sc.textColor,
            svgArt: svgCleaned.valid ? svgCleaned.svg : sc.svgArt,
        };
    });
    const thumbPal = palList[0];
    const thumbCleaned = sanitizeSvgMarkup(rec.short.thumbnail?.svgArt || scenes[0]?.svgArt || "", `up_${rec.sourceHash.slice(0, 6)}_th`);
    const thumbNeedsFix = !rec.short.thumbnail?.bgStart || isAiSlopPurple(rec.short.thumbnail.bgStart) || !ALLOWED_THEMES.has(rec.short.visualTheme);
    return {
        ...rec,
        schemaVersion: SCHEMA_VERSION,
        short: {
            ...rec.short,
            visualTheme: theme,
            thumbnail: {
                title: rec.short.thumbnail?.title || rec.short.title.slice(0, 22),
                subtitle: rec.short.thumbnail?.subtitle || rec.short.hookLine.slice(0, 16),
                badge: rec.short.thumbnail?.badge || scenes[0]?.kicker || "速報",
                bgStart: thumbNeedsFix ? thumbPal[0] : rec.short.thumbnail.bgStart,
                bgEnd: thumbNeedsFix ? thumbPal[1] : rec.short.thumbnail.bgEnd,
                accentColor: thumbNeedsFix ? thumbPal[2] : rec.short.thumbnail.accentColor,
                svgArt: thumbCleaned.valid ? thumbCleaned.svg : (scenes[0]?.svgArt || ""),
            },
            scenes,
        },
    };
}

export async function getCachedDopagakiShortOnly(
    guildId: string,
    recordId: string,
    userId?: string,
): Promise<(DopagakiShortRecord & { stats: DopagakiShortStats }) | null> {
    const cache = await readGuildCache(guildId);
    let hit = cache.entries[recordId];
    if (!hit || !hit.short?.scenes?.length) return null;

    let dirty = false;
    if (hit.schemaVersion < SCHEMA_VERSION || !ALLOWED_THEMES.has(hit.short.visualTheme)) {
        hit = upgradeLegacyThemeInPlace(hit);
        dirty = true;
    }
    const audioPath = await audioFileExists(guildId, hit.sourceHash);
    if (!audioPath || !hit.audio?.ready) {
        hit = await attachSynthesizedAudio(hit);
        dirty = true;
    }
    if (dirty) {
        await writeGuildCacheEntry(guildId, hit);
    }
    const stats = await getDopagakiStatsForRecord(guildId, recordId, userId);
    return { ...hit, cached: true, stats };
}

export async function getOrGenerateDopagakiShort(
    diary: DopagakiDiaryInput,
    options: { force?: boolean; priority?: AIRequestPriority } = {},
): Promise<DopagakiShortRecord> {
    const force = Boolean(options.force);
    const priority: AIRequestPriority = options.priority ?? "foreground";
    const sourceHash = computeSourceHash(diary);

    if (!force) {
        const cache = await readGuildCache(diary.guildId);
        const hit = cache.entries[diary.id];
        if (hit && hit.schemaVersion === SCHEMA_VERSION && hit.sourceHash === sourceHash && hit.short?.scenes?.length >= 5) {
            // Ensure neural TTS audio exists on disk
            const audioPath = await audioFileExists(diary.guildId, hit.sourceHash);
            if (audioPath && hit.audio?.ready) {
                return { ...hit, cached: true };
            }
            const enriched = await attachSynthesizedAudio(hit);
            await writeGuildCacheEntry(diary.guildId, enriched);
            return { ...enriched, cached: true };
        }
    }

    const flightKey = `${diary.guildId}:${diary.id}`;
    const existing = inFlightRequests.get(flightKey);
    if (existing) {
        return await existing;
    }

    const promise = generateAndReviewShort(diary, sourceHash, priority).finally(() => {
        if (inFlightRequests.get(flightKey) === promise) {
            inFlightRequests.delete(flightKey);
        }
    });
    inFlightRequests.set(flightKey, promise);
    return { ...(await promise), cached: false };
}
