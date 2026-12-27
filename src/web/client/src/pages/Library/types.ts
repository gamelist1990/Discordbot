export type LibraryGuildSummary = {
  id: string;
  name: string;
  icon: string | null;
  memberCount: number;
  diaryCount: number;
  channelCount: number;
  latestDate: string | null;
};

export type LibraryDiary = {
  id: string;
  date: string;
  dateLabel: string;
  monthKey: string;
  monthLabel: string;
  title: string;
  content: string;
  excerpt: string;
  channelName: string;
  updatedAt: string;
  charCount: number;
  editedByStaff?: boolean;
};

export type GuildLibraryResponse = {
  guild: { id: string; name: string; icon: string | null; memberCount: number };
  stats: {
    totalDiaries: number;
    channelCount: number;
    monthCount: number;
    latestDate: string | null;
  };
  channels: Array<{ name: string; diaryCount: number; latestDate: string }>;
  months: Array<{ key: string; label: string; count: number }>;
  diaries: LibraryDiary[];
};

export type SpinePalette = {
  base: string;
  light: string;
  dark: string;
  text: string;
  foil: string;
  headband: string;
  material: "leather" | "linen" | "cloth" | "buckram";
};

export type ShelfUnit = {
  key: string;
  channelName: string;
  channelIndex: number;
  totalChannels: number;
  shelfIndexInChannel: number; // 0-based
  totalShelvesInChannel: number;
  globalIndex: number;
  diaries: LibraryDiary[];
  dateSpan: string;
  palette: SpinePalette;
};

export type ChannelShelfSection = {
  channelName: string;
  diaryCount: number;
  shelfCount: number;
  firstShelfGlobalIndex: number;
  latestDate: string;
  palette: SpinePalette;
};

export type BookOriginRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type BookVisualProfile = {
  palette: SpinePalette;
  heightRatio: number; // 0.78 - 1.00 (authentic folio & octavo variety)
  widthGrow: number; // 0.78 - 1.28 (derived from charCount)
  bandVariant: 0 | 1 | 2;
  tiltDeg: number; // subtle organic book lean
  depthJitter: number; // subtle front-to-back shelf stagger
  pageBlockMm: number;
};

// Deep, low-saturation Bodleian / Oxford rare-book leather & archival cloth palettes
export const SPINE_PALETTES: SpinePalette[] = [
  { base: "#5a2924", light: "#743831", dark: "#341512", text: "#efe4cf", foil: "#cfb480", headband: "#a68550", material: "leather" }, // deep oxblood morocco
  { base: "#243d34", light: "#335448", dark: "#13231e", text: "#eaece5", foil: "#c8b284", headband: "#86967a", material: "linen" },   // bodleian bottle green
  { base: "#253447", light: "#344861", dark: "#141d29", text: "#eaedf2", foil: "#cbb78d", headband: "#7c8ea3", material: "buckram" }, // midnight folio navy
  { base: "#593b24", light: "#734e31", dark: "#342113", text: "#f0e5d2", foil: "#d4ba88", headband: "#b08b57", material: "leather" }, // aged russet calfskin
  { base: "#452f3d", light: "#5c4052", dark: "#271922", text: "#eee4e8", foil: "#cbb28a", headband: "#967486", material: "cloth" },   // smoked antique plum
  { base: "#3f332a", light: "#56473b", dark: "#241c17", text: "#eee7dc", foil: "#c9b286", headband: "#95816b", material: "leather" }, // smoked espresso hide
  { base: "#213f44", light: "#2f565c", dark: "#122528", text: "#e8efee", foil: "#c7b187", headband: "#6f9397", material: "linen" },   // antique mineral teal
  { base: "#522e35", light: "#6c3e47", dark: "#2e181d", text: "#efe5e7", foil: "#d0b68a", headband: "#a1727a", material: "cloth" },   // vintage claret velvet
  { base: "#3d412c", light: "#52573c", dark: "#232618", text: "#ecebe0", foil: "#cbb88a", headband: "#898f6a", material: "buckram" }, // moss archive cloth
  { base: "#523729", light: "#6b4937", dark: "#301f16", text: "#f0e6d9", foil: "#d2b98b", headband: "#a67e64", material: "leather" }, // dark chestnut leather
];

export function hashString(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function spinePaletteFor(seed: string): SpinePalette {
  const h = hashString(seed || "diary");
  return SPINE_PALETTES[h % SPINE_PALETTES.length];
}

export function bookVisualFor(diary: LibraryDiary): BookVisualProfile {
  const hId = hashString(`${diary.id}:${diary.date}`);
  const chPalette = spinePaletteFor(diary.channelName);
  const baseIdx = SPINE_PALETTES.indexOf(chPalette);

  // Rich organic variation across neighboring volumes while keeping channel harmony
  const variationOffsets = [0, 0, 5, 3, 9, 1, 7, 2];
  const offset = variationOffsets[hId % variationOffsets.length];
  const palette =
    SPINE_PALETTES[(Math.max(0, baseIdx) + offset) % SPINE_PALETTES.length];

  // Genuine folio / quarto / octavo height diversity (0.78 .. 1.00)
  const heightRatio = 0.78 + ((hId % 23) / 100);
  const charNorm = Math.min(1, Math.max(0, (diary.charCount - 160) / 3400));
  const widthGrow = Number(
    (0.78 + charNorm * 0.46 + ((hId >>> 5) % 5) * 0.016).toFixed(3),
  );
  const bandVariant = ((hId >>> 8) % 3) as 0 | 1 | 2;
  const leanSteps = ((hId >>> 11) % 5) - 2; // -2..2
  const tiltDeg = Number((leanSteps * 0.42).toFixed(2));
  const depthJitter = Number(((((hId >>> 14) % 9) - 4) * 0.0065).toFixed(4));
  const pageBlockMm = Math.round(16 + charNorm * 14);

  return {
    palette,
    heightRatio,
    widthGrow,
    bandVariant,
    tiltDeg,
    depthJitter,
    pageBlockMm,
  };
}

export function readingMinutes(chars: number): number {
  return Math.max(1, Math.round(chars / 450));
}

export function shortDateCode(dateStr: string): string {
  const cleaned = (dateStr || "").replace(/[^0-9]/g, "");
  if (cleaned.length >= 8) {
    return `${cleaned.slice(4, 6)}.${cleaned.slice(6, 8)}`;
  }
  return dateStr.slice(0, 5) || "";
}

const GENERIC_SECTION_RE =
  /^(?:(?:本日|今日|当日|この日|主な|全体|チャンネル|サーバー|雑談|チャット|会話)?の?)?(?:出来事|日記|記録|だより|便り|おたより|まとめ|概要|目次|はじめに|振り返り|総括|雑談|会話|ログ|やり取り|話題|トピック|ハイライト|決まったこと|会話の流れ|メモ|レポート|一覧|報告|様子|エピソード|おは|おはよう|こんばんは|おつかれ)(?:[（(][^）)]{1,8}[）)])?(?:まとめ|一覧|メモ|記録|ログ|集|だより|便り)?$/;

function stripNoiseForSpine(text: string, channelName?: string): string {
  let s = text || "";
  // Remove channel name mentions like "#💬｜vc組専用雑談" or "（#💬｜vc組専用雑談）"
  if (channelName) {
    const escaped = channelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`[（(]?[#＃]?\\s*${escaped}[）)]?`, "g"), "");
  }
  // Remove any Discord-style channel tags (#💬｜..., #xxx)
  s = s.replace(/[（(]?[#＃][^\s、。,.「」『』()（）【】]+[）)]?/g, "");
  // Remove emojis & pictographs so leather gold-foil spines stay dignified & legible
  try {
    s = s.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, " ");
  } catch {
    // ignore if regex engine lacks property escapes
  }
  // Remove markdown syntax & chat timestamps like "[21:30]"
  s = s.replace(/\[\d{1,2}:\d{2}\]/g, " ");
  s = s.replace(/[*_`~>\[\]]+/g, " ");
  // Remove leading full dates ("2026-10-26", "2026年10月26日") OR month-day dates ("10月26日")
  s = s.replace(
    /^\s*(?:\d{4}\s*[-/.年・]\s*)?\d{1,2}\s*[-/.月・]\s*\d{1,2}日?\s*(?:[（(][^）)]{1,4}[）)])?\s*(?:の出来事|の日記|の記録|のまとめ|の雑談|だより|便り|では|にて|の|は|に|で)?[\s、。・,.:：|｜\-—]*/,
    "",
  );
  // Strip trailing boilerplate suffixes like "の出来事" / "の日記" / "だより"
  s = s.replace(/\s*(?:の出来事|出来事|の日記|の記録|だより|便り)\s*$/g, "");
  // Remove empty parentheses left behind after stripping channel/date
  s = s.replace(/[（(]\s*[）)]/g, "");
  // Remove leading punctuation, channel pipes, or orphaned Japanese particles
  s = s.replace(/^[\s【\[「『（(、。・,.:：|｜\-—]+/, "");
  s = s.replace(
    /^(?:では|にて|から|まで|について|における|の|は|が|を|に|で)(?:[\s、。・,.:：]|(?=[ァ-ヶ一-龠a-zA-Z0-9]))?/,
    (m) => {
      if (/[\s、。・,.:：]$/.test(m)) return "";
      if (/^(?:では|にて|について|における)/.test(m)) return "";
      return m;
    },
  );
  s = s.replace(/^の(?=(?:出来事|日記|記録|まとめ|雑談|会話|ログ|様子))/, "");
  // Clean up double spaces left by mid-sentence channel tag stripping
  s = s.replace(/\s+([のにはがをでとも、。])/g, "$1");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function isDateOnlyOrGenericLine(text: string): boolean {
  const t = text.trim();
  if (!t || t.length < 3) return true;
  if (
    /^(?:\d{4}\s*[-/.年・]\s*)?\d{1,2}\s*[-/.月・]\s*\d{1,2}日?\s*(?:[（(][^）)]{1,4}[）)])?\s*(?:の出来事|の日記|の記録|のまとめ|だより|便り)?$/.test(
      t,
    )
  ) {
    return true;
  }
  if (/^[\d\-/.年・月日\s|｜#＃()（）]+$/.test(t)) return true;
  if (/^(?:の|日は|日で)/.test(t) && t.length <= 10) return true;
  if (GENERIC_SECTION_RE.test(t)) return true;
  if (/^(?:.*?の)?出来事(?:まとめ|一覧|記録)?$/.test(t)) return true;
  return false;
}

function isBoilerplateOpener(text: string): boolean {
  return /^(?:おは|こん|おつ|やっほ|ども|はい|このチャンネル|今日のこのチャンネル|今日もこのチャンネル|本日はこのチャンネル|ついにの日記|ついに\s*の日記)/.test(
    text.trim(),
  );
}

function extractBestDiaryTitle(diary: LibraryDiary): string {
  const ch = diary.channelName || "";
  const rawTitle = (diary.title || "").trim();
  const cleanedRawTitle = stripNoiseForSpine(rawTitle, ch);
  const isGenericRaw =
    !cleanedRawTitle ||
    cleanedRawTitle.includes("出来事") ||
    isDateOnlyOrGenericLine(rawTitle) ||
    isDateOnlyOrGenericLine(cleanedRawTitle) ||
    /^\d{4}[-/年・]\d{1,2}[-/月・]\d{1,2}日?\s*(?:の日記|の出来事|の\s*#)/.test(
      rawTitle,
    ) ||
    /^[\d\-/.]+\s*(?:の日記|の出来事)/.test(rawTitle);

  if (!isGenericRaw) {
    return cleanedRawTitle;
  }

  const lines = (diary.content || "").replace(/\r\n/g, "\n").split("\n");

  // Pass 1: prefer real markdown headings (## / ### / #### / #) that aren't generic or date/出来事
  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^#{1,4}\s+/.test(trimmed)) continue;
    const cleaned = stripNoiseForSpine(trimmed.replace(/^#{1,6}\s*/, ""), ch);
    if (
      !isDateOnlyOrGenericLine(cleaned) &&
      !cleaned.includes("出来事") &&
      cleaned.length >= 3
    ) {
      return cleaned;
    }
  }

  // Pass 2: look for bolded subtopics (**...**) or bracketed topics (【...】)
  for (const line of lines) {
    const m = line.match(/(?:\*\*([^*\n]{3,32})\*\*|【([^】\n]{3,28})】)/);
    if (!m) continue;
    const cleaned = stripNoiseForSpine(m[1] || m[2] || "", ch);
    if (
      !isDateOnlyOrGenericLine(cleaned) &&
      !cleaned.includes("出来事") &&
      cleaned.length >= 3
    ) {
      return cleaned;
    }
  }

  // Pass 3: look for bullet list highlights ("- 〇〇...", "・〇〇...")
  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^[-*•・]\s*/.test(trimmed)) continue;
    const cleaned = stripNoiseForSpine(trimmed.replace(/^[-*•・]+\s*/, ""), ch)
      .split(/[。！？!?]/)[0]
      .trim();
    if (
      !isDateOnlyOrGenericLine(cleaned) &&
      !cleaned.includes("出来事") &&
      cleaned.length >= 4
    ) {
      return cleaned;
    }
  }

  // Pass 4: scan up to 40 body lines for the first real substantive phrase/sentence
  for (const line of lines.slice(0, 40)) {
    const trimmed = line.trim();
    if (!trimmed || /^---+$/.test(trimmed)) continue;
    const cleaned = stripNoiseForSpine(
      trimmed.replace(/^[-*•・#>]+\s*/, ""),
      ch,
    )
      .split(/[。！？!?]/)[0]
      .trim();
    if (
      !isDateOnlyOrGenericLine(cleaned) &&
      !cleaned.includes("出来事") &&
      cleaned.length >= 4 &&
      !isBoilerplateOpener(cleaned)
    ) {
      return cleaned;
    }
  }

  if (diary.excerpt) {
    const ex = stripNoiseForSpine(diary.excerpt, ch)
      .split(/[。！？!?]/)[0]
      .trim();
    if (!isDateOnlyOrGenericLine(ex) && !ex.includes("出来事") && ex.length >= 4) {
      return ex;
    }
  }

  // Final dignified fallback: "10月26日の日記" (NEVER "の出来事"!)
  const code = shortDateCode(diary.date);
  const parts = code.split(".");
  return parts.length === 2
    ? `${Number(parts[0])}月${Number(parts[1])}日の日記`
    : "日々の日記";
}

/**
 * Full readable diary title for Preview Bar, Search Results, Book Reader Header & TOC.
 * Guarantees generic raw titles like "2026-10-26 の #💬｜vc組専用雑談 の出来事"
 * are replaced with the actual extracted diary title (and never show "の出来事").
 */
export function displayDiaryTitle(diary: LibraryDiary, maxChars = 48): string {
  const clean = extractBestDiaryTitle(diary)
    .replace(/^[\s【\[「『（(、。・,.:：|｜]+/, "")
    .replace(/[\s、。,.]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

/**
 * Compact dignified spine/cover title for 3D Book Spines & Embossed Covers.
 */
export function smartSpineTitle(diary: LibraryDiary, maxChars = 11): string {
  return displayDiaryTitle(diary, maxChars);
}

export function chunkItems<T>(items: T[], size: number): T[][] {
  const safeSize = Math.max(1, size);
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    rows.push(items.slice(i, i + safeSize));
  }
  return rows;
}

export function computeDateSpan(diaries: LibraryDiary[]): string {
  if (diaries.length === 0) return "";
  const first = diaries[0]?.dateLabel || diaries[0]?.date || "";
  const last =
    diaries[diaries.length - 1]?.dateLabel ||
    diaries[diaries.length - 1]?.date ||
    "";
  return first && last && first !== last ? `${first} 〜 ${last}` : first;
}

export function buildLibraryShelves(
  diaries: LibraryDiary[],
  channelOrder: Array<{ name: string; diaryCount: number; latestDate: string }>,
  sortOrder: "newest" | "oldest",
  booksPerShelf: number,
): {
  shelves: ShelfUnit[];
  sections: ChannelShelfSection[];
  orderedDiaries: LibraryDiary[];
} {
  const byChannel = new Map<string, LibraryDiary[]>();
  for (const d of diaries) {
    const list = byChannel.get(d.channelName) || [];
    list.push(d);
    byChannel.set(d.channelName, list);
  }

  const seen = new Set<string>();
  const orderedChannelNames: string[] = [];
  for (const ch of channelOrder) {
    if (byChannel.has(ch.name)) {
      orderedChannelNames.push(ch.name);
      seen.add(ch.name);
    }
  }
  for (const name of byChannel.keys()) {
    if (!seen.has(name)) orderedChannelNames.push(name);
  }

  const shelves: ShelfUnit[] = [];
  const sections: ChannelShelfSection[] = [];
  const orderedDiaries: LibraryDiary[] = [];
  const totalChannels = orderedChannelNames.length;

  orderedChannelNames.forEach((channelName, channelIndex) => {
    const chDiaries = [...(byChannel.get(channelName) || [])].sort((a, b) => {
      const cmp = a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
      return sortOrder === "newest" ? -cmp : cmp;
    });
    const palette = spinePaletteFor(channelName);
    const chunks = chunkItems(chDiaries, booksPerShelf);
    const firstShelfGlobalIndex = shelves.length;

    let latestDate = "";
    for (const d of chDiaries) {
      if (d.date > latestDate) latestDate = d.date;
    }

    sections.push({
      channelName,
      diaryCount: chDiaries.length,
      shelfCount: chunks.length,
      firstShelfGlobalIndex,
      latestDate,
      palette,
    });

    chunks.forEach((shelfDiaries, shelfIndexInChannel) => {
      orderedDiaries.push(...shelfDiaries);
      shelves.push({
        key: `${channelName}::shelf-${shelfIndexInChannel + 1}`,
        channelName,
        channelIndex,
        totalChannels,
        shelfIndexInChannel,
        totalShelvesInChannel: chunks.length,
        globalIndex: shelves.length,
        diaries: shelfDiaries,
        dateSpan: computeDateSpan(shelfDiaries),
        palette,
      });
    });
  });

  return { shelves, sections, orderedDiaries };
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export type DopagakiCameraMotion =
  | "zoom-in"
  | "zoom-out"
  | "pan-left"
  | "pan-right"
  | "shake"
  | "flash-pop"
  | "tilt-bounce";

export type DopagakiSceneTransition = "cut" | "flash" | "zoom-punch" | "slide-up" | "glitch";
export type DopagakiSvgMotion = "float" | "pulse" | "bounce" | "spin-slow" | "wiggle" | "stamp-slam";
export type DopagakiSpeedLineStyle = "none" | "radial" | "diagonal" | "sparkle";
export type DopagakiSeType = "don" | "swoosh" | "shakin" | "pop" | "tension" | "laugh";
export type DopagakiSceneLayout =
  | "full-canvas"
  | "discord-chat"
  | "split-vs"
  | "news-breaking"
  | "manga-panels"
  | "editorial-quote"
  | "comic-card";

export type DopagakiVisualTheme =
  | "comic-cream"
  | "variety-yellow"
  | "discord-log"
  | "retro-sky"
  | "film-journal";

export type DopagakiNarrationCue = {
  startMs: number;
  endMs: number;
  text: string;
};

export type DopagakiScene = {
  id: number;
  role: "hook" | "setup" | "twist" | "climax" | "punchline" | "outro";
  layout?: DopagakiSceneLayout;
  voice?: "nanami" | "keita" | string;
  delivery?: string;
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
  audioStartMs?: number;
  audioEndMs?: number;
  kicker: string;
  headline: string;
  caption: string;
  narration?: string;
  cues?: DopagakiNarrationCue[];
  highlightWord: string;
  onomatopoeia: string;
  stampDanmaku: string[];
  bgStart: string;
  bgEnd: string;
  accentColor: string;
  textColor: string;
  cameraMotion: DopagakiCameraMotion;
  transition: DopagakiSceneTransition;
  svgMotion: DopagakiSvgMotion;
  speedLines: DopagakiSpeedLineStyle;
  seType: DopagakiSeType;
  svgArt: string;
  canvasCode?: string;
  visualNote: string;
};

export type DopagakiThumbnail = {
  layoutStyle?: "full-art" | "magazine" | "breaking" | "discord";
  title: string;
  subtitle: string;
  badge: string;
  bgStart: string;
  bgEnd: string;
  accentColor: string;
  svgArt: string;
};

export type DopagakiShortStats = {
  views: number;
  likes: number;
  liked: boolean;
};

export type DopagakiCatalogEntry = {
  views?: number;
  likes?: number;
  liked?: boolean;
  recordId: string;
  generatedAt: string;
  title: string;
  hookLine: string;
  mood: "hype" | "chaos" | "chill" | "comedy" | "mystery" | "wholesome";
  visualTheme?: DopagakiVisualTheme;
  tags: string[];
  sceneCount: number;
  totalDurationSec: number;
  reviewScore: number;
  reviewPassed: boolean;
  hasAudio?: boolean;
  thumbnail: DopagakiThumbnail;
};

export type DopagakiShortScript = {
  concept?: string;
  renderMode?: "canvas-program" | "freeform-studio" | "editorial-v4";
  artDirection?: string;
  canvasProgram?: string;
  title: string;
  hookLine: string;
  mood: "hype" | "chaos" | "chill" | "comedy" | "mystery" | "wholesome";
  visualTheme?: DopagakiVisualTheme;
  bpm: number;
  tags: string[];
  outroTeaser: string;
  thumbnail?: DopagakiThumbnail;
  scenes: DopagakiScene[];
};

export type DopagakiReviewScores = {
  hook: number;
  fidelity: number;
  japaneseTempo: number;
  svgVisual: number;
  readability: number;
  overall: number;
};

export type DopagakiReviewReport = {
  scores: DopagakiReviewScores;
  passed: boolean;
  iterations: number;
  selectedIteration: number;
  critiques: string[];
  deterministicIssues: string[];
  reviewedAt: string;
};

export type DopagakiAudioMeta = {
  ready: boolean;
  voice: string;
  totalDurationMs: number;
  url: string | null;
  hasBgm?: boolean;
  bgmStyle?: string;
};

export type DopagakiShortRecord = {
  schemaVersion: number;
  recordId: string;
  guildId: string;
  sourceUpdatedAt: string;
  sourceHash: string;
  generatedAt: string;
  model: string;
  cached?: boolean;
  audio?: DopagakiAudioMeta;
  stats?: DopagakiShortStats;
  diaryMeta: {
    title: string;
    date: string;
    dateLabel: string;
    channelName: string;
  };
  review: DopagakiReviewReport;
  short: DopagakiShortScript;
};
