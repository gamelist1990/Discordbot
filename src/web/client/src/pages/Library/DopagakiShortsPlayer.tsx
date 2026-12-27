import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dopagakiAudio } from "./dopagakiAudio";
import { recordShortOnDevice } from "./dopagakiRecorder";
import { DopagakiCanvasStage, exportCanvasProgramOnDevice } from "./DopagakiCanvasStage";
import { sanitizeClientSvg } from "./svgSanitizer";
import {
  displayDiaryTitle,
  hashString,
  type DopagakiCatalogEntry,
  type DopagakiNarrationCue,
  type DopagakiScene,
  type DopagakiShortRecord,
  type DopagakiShortStats,
  type DopagakiVisualTheme,
  type LibraryDiary,
} from "./types";
import styles from "./DopagakiShortsPlayer.module.css";

interface DopagakiShortsPlayerProps {
  guildId: string;
  guildName: string;
  diaries: LibraryDiary[];
  initialIndex?: number;
  onClose: () => void;
  onOpenOriginalDiary: (diary: LibraryDiary) => void;
}

type ShortEntryState = {
  status: "idle" | "loading" | "ready" | "error";
  data?: DopagakiShortRecord;
  error?: string;
};

const BGM_LABELS: Record<string, string> = { "beatbox-rap": "♪ Beatbox Rap", "musical-show": "♪ Musical", "anime-op": "♪ Anime OP", "variety-pop": "♪ Variety", "lofi-chill": "♪ Lo-Fi", "news-tension": "♪ Breaking" };
const SPEED_OPTIONS = [1, 1.25, 1.5, 0.75] as const;

const EDITORIAL_THEMES: Array<{
  id: DopagakiVisualTheme;
  bgStart: string;
  bgEnd: string;
  accent: string;
  dark: boolean;
}> = [
  { id: "comic-cream", bgStart: "#faf4e8", bgEnd: "#f2e5cb", accent: "#dc2626", dark: false },
  { id: "variety-yellow", bgStart: "#fffbeb", bgEnd: "#fef08a", accent: "#e11d48", dark: false },
  { id: "discord-log", bgStart: "#1e2025", bgEnd: "#2b2d31", accent: "#f59e0b", dark: true },
  { id: "retro-sky", bgStart: "#eff6ff", bgEnd: "#dbeafe", accent: "#ea580c", dark: false },
  { id: "film-journal", bgStart: "#f4ede1", bgEnd: "#e7dcc8", accent: "#15803d", dark: false },
];

function firstGrapheme(str: string, fallback = "日"): string {
  const chars = Array.from((str || "").trim());
  return chars[0] || fallback;
}

function accentInkFor(hex: string): string {
  const clean = (hex || "").replace("#", "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return "#ffffff";
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.56 ? "#111111" : "#ffffff";
}

function isDarkHex(hex: string): boolean {
  const clean = (hex || "").replace("#", "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return false;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.28;
}

function formatViews(views: number): string {
  const n = Math.max(0, Math.floor(views || 0));
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万回視聴`;
  return `${n.toLocaleString()}回視聴`;
}

/**
 * Slice any long narration cue into snappy 10-15 char YouTube Shorts micro-telops
 * so ONLY 1-2 ultra-readable lines flash per beat (zero 4-line walls of text!).
 */
function buildMicroTelops(sc: DopagakiScene, winStart: number, winEnd: number): DopagakiNarrationCue[] {
  const rawCues: DopagakiNarrationCue[] =
    sc.cues && sc.cues.length > 0
      ? sc.cues
      : [{ startMs: winStart, endMs: winEnd, text: sc.narration || sc.headline || sc.caption || "" }];

  const out: DopagakiNarrationCue[] = [];
  for (const cue of rawCues) {
    const clean = (cue.text || "").trim();
    if (!clean) continue;
    const parts = clean
      .split(/(?<=[。！？、!?])|\s+/)
      .map((p) => p.trim())
      .filter(Boolean);

    const chunks: string[] = [];
    for (const p of parts) {
      const chars = Array.from(p);
      if (chars.length <= 15) {
        if (chunks.length > 0 && Array.from(chunks[chunks.length - 1]).length + chars.length <= 14) {
          chunks[chunks.length - 1] += p;
        } else {
          chunks.push(p);
        }
      } else {
        for (let i = 0; i < chars.length; i += 13) {
          chunks.push(chars.slice(i, i + 13).join(""));
        }
      }
    }

    const totalChars = Math.max(1, chunks.reduce((a, c) => a + Array.from(c).length, 0));
    const dur = Math.max(300, cue.endMs - cue.startMs);
    let cur = cue.startMs;
    chunks.forEach((txt, idx) => {
      const share = Math.round((Array.from(txt).length / totalChars) * dur);
      const end = idx === chunks.length - 1 ? cue.endMs : Math.min(cue.endMs, cur + Math.max(320, share));
      out.push({ startMs: cur, endMs: Math.max(cur + 250, end), text: txt });
      cur = end;
    });
  }

  return out.length > 0 ? out : [{ startMs: winStart, endMs: winEnd, text: sc.headline || "" }];
}

/** Highlight numbers, quotes, and highlightWord in viral yellow/red (strict 3-color rule!) */
function renderStyledTelop(text: string, highlightWord?: string) {
  const hw = (highlightWord || "").trim();
  const tokenRe = hw
    ? new RegExp(`(${hw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|「[^」]{1,10}」|\\d+[時分秒回個本件人%倍]?)`, "g")
    : /(「[^」]{1,10}」|\d+[時分秒回個本件人%倍]?|!?[!?]{2,})/g;

  const parts = text.split(tokenRe);
  return parts.map((part, i) => {
    if (!part) return null;
    if (hw && part === hw) {
      return (
        <span key={i} className={styles.telopRedWord}>
          {part}
        </span>
      );
    }
    if (/^(「|『|\d)/.test(part)) {
      return (
        <span key={i} className={styles.telopAccentWord}>
          {part}
        </span>
      );
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

function buildEditorialCoverForDiary(diary: LibraryDiary, idx: number) {
  const text = `${diary.title} ${diary.channelName} ${diary.excerpt}`.toLowerCase();
  const h = hashString(diary.id);
  let theme = EDITORIAL_THEMES[h % EDITORIAL_THEMES.length];
  let topicTag = `#${Array.from(diary.channelName).slice(0, 6).join("")}`;
  let svg = "";

  if (/深夜|夜|寝|24時|01:|02:/.test(text)) {
    theme = EDITORIAL_THEMES[2];
    topicTag = "深夜ログ";
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360"><g class="svg-hero"><path d="M214 78 A96 96 0 1 0 282 224 A76 76 0 1 1 214 78 Z" fill="#fde047" stroke="#111111" stroke-width="8" stroke-linejoin="round"/><circle cx="242" cy="116" r="12" fill="#ffffff" stroke="#111111" stroke-width="5"/></g></svg>`;
  } else if (/マイクラ|ゲーム|pvp|原神|編成|ボス|クリア/.test(text)) {
    theme = EDITORIAL_THEMES[3];
    topicTag = "ゲーム回";
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360"><g class="svg-hero"><rect x="64" y="114" width="232" height="132" rx="46" fill="#ffffff" stroke="#111111" stroke-width="8"/><rect x="104" y="166" width="52" height="20" rx="5" fill="#111111"/><rect x="120" y="150" width="20" height="52" rx="5" fill="#111111"/><circle cx="222" cy="164" r="13" fill="#ea580c" stroke="#111111" stroke-width="5"/><circle cx="252" cy="190" r="13" fill="#2563eb" stroke="#111111" stroke-width="5"/></g></svg>`;
  } else {
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360"><g class="svg-hero"><rect x="92" y="76" width="176" height="208" rx="18" fill="#ffffff" stroke="#111111" stroke-width="8"/><rect x="92" y="76" width="32" height="208" rx="8" fill="${theme.accent}" stroke="#111111" stroke-width="8"/><line x1="146" y1="128" x2="240" y2="128" stroke="#111111" stroke-width="8" stroke-linecap="round"/><line x1="146" y1="164" x2="228" y2="164" stroke="#111111" stroke-width="8" stroke-linecap="round"/></g></svg>`;
  }

  return { theme, svg: sanitizeClientSvg(svg, `ed_${idx}`), topicTag };
}

function computeSceneTimeline(scenes: DopagakiScene[], totalAudioMs?: number) {
  let cursor = 0;
  return scenes.map((sc, i) => {
    if (typeof sc.audioStartMs === "number" && typeof sc.audioEndMs === "number" && sc.audioEndMs > sc.audioStartMs) {
      return { startMs: sc.audioStartMs, endMs: sc.audioEndMs };
    }
    const dur = Math.max(1600, sc.durationMs || 3000);
    const startMs = cursor;
    cursor += dur;
    const endMs = i === scenes.length - 1 && totalAudioMs && totalAudioMs > startMs ? totalAudioMs : cursor;
    return { startMs, endMs };
  });
}

const EditorialMotionCanvas: React.FC<{
  active: boolean;
  paused: boolean;
  isDark: boolean;
  accentColor: string;
  bpm: number;
  transitionBurstRef: React.MutableRefObject<number>;
}> = ({ active, paused, isDark, accentColor, bpm, transitionBurstRef }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !active) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));
    };
    resize();

    const startTime = performance.now();

    const draw = (now: number) => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      const t = paused ? 0 : (now - startTime) / 1000;
      const beatPhase = ((t * (bpm / 60)) % 1 + 1) % 1;
      const beatKick = Math.pow(1 - beatPhase, 3);

      const spacing = 22 * dpr;
      const offsetX = (t * 16 * dpr) % spacing;
      const offsetY = (t * 10 * dpr) % spacing;
      ctx.fillStyle = isDark ? "rgba(255,255,255,0.06)" : "rgba(17,17,20,0.06)";
      for (let y = -spacing; y < h + spacing; y += spacing) {
        const wave = Math.sin(y / (85 * dpr) + t * 1.6) * 0.45 + 0.55;
        const r = (1.1 + wave * 1.15) * dpr;
        for (let x = -spacing; x < w + spacing; x += spacing) {
          ctx.beginPath();
          ctx.arc(x + offsetX, y + offsetY, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      const burst = transitionBurstRef.current;
      if (burst > 0.02) {
        ctx.save();
        ctx.strokeStyle = accentColor;
        ctx.globalAlpha = burst * 0.35;
        ctx.lineWidth = 3.5 * dpr;
        for (let i = 0; i < 12; i++) {
          const sx = ((i * 0.11 + t * 0.6) % 1) * w;
          ctx.beginPath();
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx - h * 0.25, h);
          ctx.stroke();
        }
        ctx.restore();
        transitionBurstRef.current = Math.max(0, burst - 0.06);
      }

      // Live audio-reactive rhythm waveform
      const bars = 26;
      const barW = (w * 0.72) / bars;
      const baseX = w * 0.14;
      const baseY = h - 142 * dpr;
      ctx.save();
      ctx.fillStyle = accentColor;
      ctx.globalAlpha = isDark ? 0.3 : 0.22;
      for (let i = 0; i < bars; i++) {
        const amp = paused
          ? 0.12
          : 0.2 + 0.58 * Math.abs(Math.sin(t * 8.2 + i * 0.52)) * (0.65 + beatKick * 0.6);
        const bh = amp * 24 * dpr;
        ctx.fillRect(baseX + i * barW, baseY - bh / 2, barW * 0.54, bh);
      }
      ctx.restore();

      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, [active, paused, isDark, accentColor, bpm, transitionBurstRef]);

  return <canvas ref={canvasRef} className={styles.motionCanvas} aria-hidden="true" />;
};

interface ShortSlideProps {
  guildId: string;
  diary: LibraryDiary;
  index: number;
  total: number;
  isActive: boolean;
  entry: ShortEntryState;
  stats: DopagakiShortStats;
  paused: boolean;
  speed: number;
  soundEnabled: boolean;
  downloading: boolean;
  downloadPct: number;
  onTogglePause: () => void;
  onToggleSound: () => void;
  onCycleSpeed: () => void;
  onToggleLike: () => void;
  onDownloadMp4: () => void;
  onRetry: () => void;
  onOpenOriginal: () => void;
  onAdvanceNextDiary: () => void;
}

const ShortSlide: React.FC<ShortSlideProps> = ({
  diary,
  index,
  total,
  isActive,
  entry,
  stats,
  paused,
  speed,
  soundEnabled,
  downloading,
  downloadPct,
  onTogglePause,
  onToggleSound,
  onCycleSpeed,
  onToggleLike,
  onDownloadMp4,
  onRetry,
  onOpenOriginal,
  onAdvanceNextDiary,
}) => {
  const scenes = entry.data?.short.scenes ?? [];
  const audioUrl = entry.data?.audio?.ready ? entry.data.audio.url : null;
  const bpm = entry.data?.short.bpm || 130;
  const mood = entry.data?.short.mood || "comedy";
  const visualTheme: DopagakiVisualTheme = entry.data?.short.visualTheme || "comic-cream";

  const timeline = useMemo(
    () => computeSceneTimeline(scenes, entry.data?.audio?.totalDurationMs),
    [scenes, entry.data?.audio?.totalDurationMs],
  );
  const totalDurationMs = useMemo(
    () => (timeline.length ? timeline[timeline.length - 1].endMs : 20000),
    [timeline],
  );

  // Precompute snappy <= 15-char viral micro-telops for every scene
  const microTelopsPerScene = useMemo(
    () =>
      scenes.map((sc, i) => {
        const win = timeline[i] ?? { startMs: 0, endMs: 3000 };
        return buildMicroTelops(sc, win.startMs, win.endMs);
      }),
    [scenes, timeline],
  );

  const audioRef = useRef<HTMLAudioElement>(null);
  const transitionBurstRef = useRef<number>(0);
  const lastFrameTsRef = useRef<number | null>(null);
  const fallbackClockMsRef = useRef<number>(0);
  const lastCenterTapRef = useRef<number>(0);

  const [videoTimeMs, setVideoTimeMs] = useState(0);
  const [sceneIndex, setSceneIndex] = useState(0);
  const [exitingScene, setExitingScene] = useState<{ scene: DopagakiScene; key: number } | null>(null);
  const [transitionKey, setTransitionKey] = useState(0);
  const [likeBurstKey, setLikeBurstKey] = useState(0);
  const [resumeFlashKey, setResumeFlashKey] = useState(0);
  const prevPausedRef = useRef(paused);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  const prevSceneIdxRef = useRef(0);
  const prevTelopIdxRef = useRef(-1);
  const telopPulseRef = useRef(0);
  const exitTimerRef = useRef<number | null>(null);

  useEffect(() => {
    fallbackClockMsRef.current = 0;
    lastFrameTsRef.current = null;
    prevSceneIdxRef.current = 0;
    prevTelopIdxRef.current = -1;
    setVideoTimeMs(0);
    setSceneIndex(0);
    setExitingScene(null);
    setTransitionKey((k) => k + 1);
    transitionBurstRef.current = 1;
    if (audioRef.current) audioRef.current.currentTime = 0;
  }, [isActive, entry.data?.generatedAt, diary.id]);

  const isCanvasProgram = entry.data?.short?.renderMode === "canvas-program" && (Boolean(entry.data?.short?.canvasProgram) || scenes.some((sc) => Boolean(sc.canvasCode)));
  const isFreeformStudio = isCanvasProgram || entry.data?.short?.renderMode === "freeform-studio";
  const mp3HasBgm = Boolean(entry.data?.audio?.ready && entry.data?.audio?.hasBgm);

  useEffect(() => {
    if (isActive && prevPausedRef.current && !paused) {
      setResumeFlashKey((k) => k + 1);
    }
    prevPausedRef.current = paused;
  }, [paused, isActive]);

  useEffect(() => {
    const el = audioRef.current;
    if (!isActive || entry.status !== "ready") {
      if (el) el.pause();
      return;
    }
    if (paused) {
      if (el) el.pause();
      dopagakiAudio.stopBgm();
      return;
    }
    if (soundEnabled && !mp3HasBgm) dopagakiAudio.startBgm(bpm, mood);
    else dopagakiAudio.stopBgm();

    if (el && audioUrl) {
      el.playbackRate = speed;
      el.muted = !soundEnabled;
      const playPromise = el.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise
          .then(() => setAutoplayBlocked(false))
          .catch(() => {
            if (soundEnabled) setAutoplayBlocked(true);
          });
      }
    }

    return () => {
      if (el) el.pause();
      dopagakiAudio.stopBgm();
    };
  }, [isActive, paused, soundEnabled, speed, audioUrl, entry.status, bpm, mood, mp3HasBgm]);

  useEffect(() => {
    if (!isActive || scenes.length === 0) return;
    if (prevSceneIdxRef.current !== sceneIndex) {
      const prevScene = scenes[prevSceneIdxRef.current];
      prevSceneIdxRef.current = sceneIndex;
      prevTelopIdxRef.current = -1;
      setTransitionKey((k) => k + 1);
      transitionBurstRef.current = 1;

      const cur = scenes[sceneIndex];
      if (cur && soundEnabled && !paused) dopagakiAudio.play(cur.seType);

      if (prevScene) {
        if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
        setExitingScene({ scene: prevScene, key: Date.now() });
        exitTimerRef.current = window.setTimeout(() => setExitingScene(null), 300);
      }
    }
  }, [sceneIndex, isActive, scenes, soundEnabled, paused]);

  useEffect(() => () => { if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current); }, []);

  useEffect(() => {
    if (!isActive || paused || entry.status !== "ready" || scenes.length === 0) {
      lastFrameTsRef.current = null;
      return;
    }

    let rafId = 0;
    const tick = (ts: number) => {
      const el = audioRef.current;
      let curMs = fallbackClockMsRef.current;

      if (el && audioUrl && !el.paused && !el.ended && el.readyState >= 2) {
        curMs = el.currentTime * 1000;
        fallbackClockMsRef.current = curMs;
      } else {
        if (lastFrameTsRef.current === null) lastFrameTsRef.current = ts;
        const dt = Math.min(80, ts - lastFrameTsRef.current) * speed;
        lastFrameTsRef.current = ts;
        curMs += dt;
        fallbackClockMsRef.current = curMs;
      }

      if (curMs >= totalDurationMs) {
        fallbackClockMsRef.current = 0;
        lastFrameTsRef.current = null;
        if (index < total - 1) {
          onAdvanceNextDiary();
        } else {
          if (el) {
            el.currentTime = 0;
            el.play().catch(() => undefined);
          }
          setVideoTimeMs(0);
          setSceneIndex(0);
        }
        return;
      }

      setVideoTimeMs(curMs);
      if (telopPulseRef.current > 0) telopPulseRef.current = Math.max(0, telopPulseRef.current - 0.08);

      let nextIdx = 0;
      for (let i = 0; i < timeline.length; i++) {
        if (curMs >= timeline[i].startMs) nextIdx = i;
      }
      setSceneIndex((cur) => (cur === nextIdx ? cur : nextIdx));

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      lastFrameTsRef.current = null;
    };
  }, [isActive, paused, entry.status, scenes.length, audioUrl, speed, totalDurationMs, timeline, index, total, onAdvanceNextDiary]);

  const jumpToScene = useCallback(
    (nextIdx: number) => {
      if (timeline.length === 0) return;
      const clamped = Math.max(0, Math.min(timeline.length - 1, nextIdx));
      const targetMs = timeline[clamped].startMs;
      fallbackClockMsRef.current = targetMs;
      if (audioRef.current && audioUrl) audioRef.current.currentTime = targetMs / 1000;
      setVideoTimeMs(targetMs);
      setSceneIndex(clamped);
    },
    [timeline, audioUrl],
  );

  const handleCenterTap = useCallback(() => {
    if (autoplayBlocked && audioRef.current) {
      dopagakiAudio.unlock();
      audioRef.current.muted = false;
      audioRef.current.play().then(() => setAutoplayBlocked(false)).catch(() => undefined);
      return;
    }
    const now = Date.now();
    if (now - lastCenterTapRef.current < 280) {
      if (!stats.liked) onToggleLike();
      setLikeBurstKey((k) => k + 1);
      dopagakiAudio.play("pop");
      lastCenterTapRef.current = 0;
      return;
    }
    lastCenterTapRef.current = now;
    onTogglePause();
  }, [autoplayBlocked, stats.liked, onToggleLike, onTogglePause]);

  const activeScene: DopagakiScene | undefined = scenes[sceneIndex] ?? scenes[0];
  const activeWindow = timeline[sceneIndex] ?? { startMs: 0, endMs: 3000 };
  const sceneDur = Math.max(400, activeWindow.endMs - activeWindow.startMs);
  const sceneP = Math.max(0, Math.min(1, (videoTimeMs - activeWindow.startMs) / sceneDur));
  const totalProgressPct = Math.min(100, Math.round((videoTimeMs / Math.max(1, totalDurationMs)) * 100));

  // Resolve CURRENT snappy 10-15 char spoken micro-telop & trigger beat-synced micro-zoom pulse!
  const activeMicroTelops = microTelopsPerScene[sceneIndex] ?? [];
  let activeTelopIdx = 0;
  for (let i = 0; i < activeMicroTelops.length; i++) {
    if (videoTimeMs >= activeMicroTelops[i].startMs - 50) activeTelopIdx = i;
  }
  const activeTelop = activeMicroTelops[activeTelopIdx];
  if (prevTelopIdxRef.current !== activeTelopIdx && isActive) {
    prevTelopIdxRef.current = activeTelopIdx;
    telopPulseRef.current = 1;
  }

  const cameraTransform = useMemo(() => {
    if (!activeScene) return "none";
    const tSec = videoTimeMs / 1000;
    const beatPhase = ((tSec * (bpm / 60)) % 1 + 1) % 1;
    const beatBump = Math.pow(1 - beatPhase, 4) * 0.02 + telopPulseRef.current * 0.028;
    const easeP = 1 - Math.pow(1 - sceneP, 2.2);
    const swayX = Math.sin(tSec * 2.1) * 3.0;
    const swayY = Math.cos(tSec * 1.7) * 2.4;
    let scale = 1.0 + beatBump;
    let tx = swayX;
    let ty = swayY;
    let rot = Math.sin(tSec * 1.4) * 0.65;

    switch (activeScene.cameraMotion) {
      case "zoom-in": scale += 0.96 + easeP * 0.1 - 1; break;
      case "zoom-out": scale += 1.09 - easeP * 0.1 - 1; break;
      case "pan-left": tx += 14 - easeP * 26; scale += 0.03; break;
      case "pan-right": tx += -14 + easeP * 26; scale += 0.03; break;
      case "shake":
        if (sceneP < 0.25) {
          const decay = 1 - sceneP / 0.25;
          tx += Math.sin(sceneP * 75) * 8 * decay;
          rot += Math.cos(sceneP * 62) * 2.5 * decay;
        }
        scale += 0.02 + easeP * 0.04;
        break;
      case "tilt-bounce": rot += (1 - easeP) * -3.5; scale += 0.95 + easeP * 0.08 - 1; break;
      default: scale += (sceneP < 0.18 ? 1.09 - sceneP * 0.42 : 1.0 + sceneP * 0.06) - 1; break;
    }

    return `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)}) rotate(${rot.toFixed(2)}deg)`;
  }, [activeScene, videoTimeMs, bpm, sceneP]);

  const showOnomatopoeia = sceneP >= 0.1;

  const safeSvg = useMemo(() => {
    if (!activeScene?.svgArt) return "";
    return sanitizeClientSvg(activeScene.svgArt, `c_${index}_${sceneIndex}`);
  }, [activeScene?.svgArt, index, sceneIndex]);

  const exitingSvg = useMemo(() => {
    if (!exitingScene?.scene.svgArt) return "";
    return sanitizeClientSvg(exitingScene.scene.svgArt, `ex_${index}_${exitingScene.key}`);
  }, [exitingScene, index]);

  const isDarkScene = activeScene ? isDarkHex(activeScene.bgStart) : visualTheme === "discord-log";

  const renderViralTelopBlock = (sc: DopagakiScene) => (
    <div className={styles.telopArea}>
      {sc.headline && sc.textPosition !== "none" && (
        <div className={styles.sectionChip} data-testid="dopagaki-headline">
          {sc.headline}
        </div>
      )}
      <p
        key={`tp-${sceneIndex}-${activeTelopIdx}`}
        className={styles.viralTelop}
        data-testid="dopagaki-caption"
      >
        {renderStyledTelop(activeTelop?.text || sc.headline || sc.narration || "", sc.highlightWord)}
      </p>
    </div>
  );

  const actionRail = (
    <aside className={styles.actionRail} aria-label="ショート動画操作">
      <div className={styles.railItem}>
        <button
          type="button"
          className={`${styles.railCircleBtn} ${stats.liked ? styles.railCircleActive : ""}`}
          onClick={() => {
            onToggleLike();
            if (!stats.liked) setLikeBurstKey((k) => k + 1);
            dopagakiAudio.play("pop");
          }}
          title="いいね"
          data-testid="dopagaki-like-btn"
        >
          <span className="material-icons" style={{ fontSize: 21 }}>thumb_up</span>
        </button>
        <span className={styles.railLabel} data-testid="dopagaki-like-count">
          {stats.likes > 0 ? stats.likes.toLocaleString() : "いいね"}
        </span>
      </div>

      <div className={styles.railItem}>
        <button
          type="button"
          className={`${styles.railCircleBtn} ${soundEnabled ? styles.railCircleActive : ""}`}
          onClick={() => { setAutoplayBlocked(false); onToggleSound(); }}
          title={soundEnabled ? "音声・BGMをミュート" : "音声・BGMをオン"}
          data-testid="dopagaki-se-btn"
        >
          <span className="material-icons-outlined" style={{ fontSize: 21 }}>
            {soundEnabled ? "volume_up" : "volume_off"}
          </span>
        </button>
        <span className={styles.railLabel}>{soundEnabled ? "音声ON" : "消音"}</span>
      </div>

      <div className={styles.railItem}>
        <button
          type="button"
          className={styles.railCircleBtn}
          onClick={onCycleSpeed}
          title="再生速度を切り替え"
          data-testid="dopagaki-speed-btn"
        >
          <span className="material-icons-outlined" style={{ fontSize: 20 }}>speed</span>
        </button>
        <span className={styles.railLabel}>{speed}x</span>
      </div>

      <div className={styles.railItem}>
        <button
          type="button"
          className={styles.railCircleBtn}
          onClick={onOpenOriginal}
          title="元の日記を読む"
          data-testid="dopagaki-original-btn"
        >
          <span className="material-icons-outlined" style={{ fontSize: 20 }}>auto_stories</span>
        </button>
        <span className={styles.railLabel}>元日記</span>
      </div>

      <div className={styles.railItem}>
        <button
          type="button"
          className={styles.railCircleBtn}
          onClick={onDownloadMp4}
          disabled={downloading || entry.status !== "ready"}
          title="この端末で動画を書き出して保存"
          data-testid="dopagaki-download-btn"
        >
          <span className={`material-icons-outlined ${downloading ? styles.spinIcon : ""}`} style={{ fontSize: 20 }}>
            {downloading ? "autorenew" : "download"}
          </span>
        </button>
        <span className={styles.railLabel}>{downloading ? `${downloadPct}%` : "保存"}</span>
      </div>
    </aside>
  );

  return (
    <section
      className={styles.slideOuter}
      data-slide-index={index}
      data-testid={`dopagaki-slide-${index}`}
      aria-label={`${displayDiaryTitle(diary)} ショート動画`}
    >
      {audioUrl && (
        <audio
          ref={audioRef}
          src={audioUrl}
          preload="auto"
          playsInline
          onEnded={() => {
            if (isActive && !paused) {
              if (index < total - 1) onAdvanceNextDiary();
              else jumpToScene(0);
            }
          }}
        />
      )}

      <div className={styles.shortsUnit}>
        <div className={styles.videoFrame}>
          {entry.status === "loading" || entry.status === "idle" ? (
            <div className={styles.centerState} data-testid="dopagaki-loading">
              <div className={styles.loadingOrb} />
              <h2 className={styles.stateTitle}>ショート動画を読み込み中…</h2>
              <p className={styles.stateSub}>「{displayDiaryTitle(diary)}」を準備しています。</p>
            </div>
          ) : entry.status === "error" || !entry.data || !activeScene ? (
            <div className={styles.centerState}>
              <span className="material-icons-outlined" style={{ fontSize: 42, color: "#ff0033" }}>smart_display</span>
              <h2 className={styles.stateTitle}>ショート動画を読み込めませんでした</h2>
              <p className={styles.stateSub}>{entry.error || "時間をおいてもう一度お試しください。"}</p>
              <div className={styles.stateBtnRow}>
                <button type="button" className={styles.statePrimaryBtn} onClick={onRetry}>再試行</button>
                <button type="button" className={styles.stateGhostBtn} onClick={onOpenOriginal}>元の日記を読む</button>
              </div>
            </div>
          ) : (
            <div
              className={`${styles.videoCanvasRoot} ${styles[`theme_${visualTheme}`] ?? styles["theme_comic-cream"]} ${
                paused ? styles.stagePaused : ""
              }`}
              style={
                {
                  "--sc-bg-start": activeScene.bgStart,
                  "--sc-bg-end": activeScene.bgEnd,
                  "--sc-accent": activeScene.accentColor,
                  "--sc-accent-ink": accentInkFor(activeScene.accentColor),
                  "--sc-ink": activeScene.textColor,
                  "--beat-dur": `${(60 / Math.max(80, bpm)).toFixed(3)}s`,
                } as React.CSSProperties
              }
            >
              {!isFreeformStudio && <EditorialMotionCanvas
                active={isActive}
                paused={paused}
                isDark={isDarkScene}
                accentColor={activeScene.accentColor}
                bpm={bpm}
                transitionBurstRef={transitionBurstRef}
              />}

              {/* Top Scene Progress Segments */}
              <div className={styles.progressBarRow} role="tablist" aria-label="シーン進行バー">
                {scenes.map((sc, sIdx) => {
                  const win = timeline[sIdx];
                  const widthPct =
                    sIdx < sceneIndex
                      ? 100
                      : sIdx === sceneIndex && win
                        ? Math.round(
                            Math.max(0, Math.min(100, ((videoTimeMs - win.startMs) / Math.max(1, win.endMs - win.startMs)) * 100)),
                          )
                        : 0;
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      className={styles.progressSegTrack}
                      aria-label={`シーン ${sIdx + 1}`}
                      onClick={(e) => { e.stopPropagation(); jumpToScene(sIdx); }}
                    >
                      <div className={styles.progressSegFill} style={{ width: `${widthPct}%` }} />
                    </button>
                  );
                })}
              </div>

              {/* Pinned Top Viral TV Hook Banner (only for legacy editorial mode; freeform-studio draws its own bespoke world!) */}
              {!isFreeformStudio && (
              <div className={styles.pinnedHookBanner}>
                <span className={styles.pinnedHookTag}>{entry.data.short.thumbnail?.badge || "話題"}</span>
                <span className={styles.pinnedHookTitle}>{entry.data.short.title}</span>
              </div>
              )}

              {autoplayBlocked && soundEnabled && (
                <button type="button" className={styles.unmuteBanner} onClick={handleCenterTap}>
                  <span className="material-icons" style={{ fontSize: 16 }}>volume_up</span>
                  <span>タップして音声再生</span>
                </button>
              )}

              {/* Outgoing Scene Layer */}
              {exitingScene && (
                <div
                  key={`ex-${exitingScene.key}`}
                  className={`${styles.sceneLayer} ${styles.layerExiting} ${
                    exitingScene.scene.transition === "slide-up" ? styles["layerExiting_slide-up"] : ""
                  }`}
                  aria-hidden="true"
                >
                  {exitingSvg && (
                    <div className={styles.artCardFrame}>
                      <div className={styles.svgArtInner} dangerouslySetInnerHTML={{ __html: exitingSvg }} />
                    </div>
                  )}
                </div>
              )}

              {/* Active Free-Layout Scene Layer */}
              <div
                key={`in-${transitionKey}`}
                className={`${styles.sceneLayer} ${styles.layerEntering} ${
                  activeScene.transition === "slide-up"
                    ? styles["layerEntering_slide-up"]
                    : activeScene.transition === "flash"
                      ? styles["layerEntering_flash"]
                      : ""
                }`}
              >
                {isCanvasProgram ? (
                  <>
                    <DopagakiCanvasStage
                      scenes={scenes}
                      canvasProgram={entry.data.short.canvasProgram}
                      bpm={bpm}
                      sceneIndex={sceneIndex}
                      sceneTimeSec={Math.max(0, (videoTimeMs - (activeWindow?.startMs || 0)) / 1000)}
                      sceneProgress={sceneP}
                      sceneDurSec={Math.max(0.8, ((activeWindow?.endMs || 3000) - (activeWindow?.startMs || 0)) / 1000)}
                      paused={paused || !isActive}
                      cueText={activeTelopText}
                    />
                    {activeScene.subtitleStyle !== "none" && activeTelopText && (
                      <div
                        className={`${styles.freeformSubWrap} ${styles[`sub_${activeScene.subtitleStyle || "minimal"}`] || styles.sub_minimal}`}
                        data-testid="dopagaki-caption"
                      >
                        <div key={`cp-${sceneIndex}-${activeTelopIdx}`} className={styles.freeformSubText}>
                          {activeTelopText}
                        </div>
                      </div>
                    )}
                  </>
                ) : isFreeformStudio ? (
                  <>
                    <div
                      className={styles.freeformCanvasWrap}
                      style={{ transform: cameraTransform }}
                      data-testid="dopagaki-svg-stage"
                      dangerouslySetInnerHTML={{ __html: safeSvg }}
                    />
                    {activeScene.subtitleStyle !== "none" && activeTelopText && (
                      <div
                        className={`${styles.freeformSubWrap} ${styles[`sub_${activeScene.subtitleStyle || "minimal"}`] || styles.sub_minimal}`}
                        data-testid="dopagaki-caption"
                      >
                        <div key={`ff-${sceneIndex}-${activeTelopIdx}`} className={styles.freeformSubText}>
                          {activeTelopText}
                        </div>
                      </div>
                    )}
                  </>
                ) : activeScene.layout === "full-canvas" ? (
                  <>
                    <div
                      className={styles.fullCanvasWrap}
                      style={{ transform: cameraTransform }}
                      data-testid="dopagaki-svg-stage"
                      dangerouslySetInnerHTML={{ __html: safeSvg }}
                    />
                    <div
                      className={`${styles.fullCanvasOverlay} ${
                        styles[`pos_${activeScene.textPosition || "bottom"}`] ?? styles.pos_bottom
                      }`}
                    >
                      {renderViralTelopBlock(activeScene)}
                    </div>
                  </>
                ) : activeScene.layout === "split-vs" && activeScene.splitTop && activeScene.splitBottom ? (
                  <div className={styles.splitStage} style={{ transform: cameraTransform }}>
                    <div className={`${styles.splitHalf} ${styles.splitTopHalf}`} style={{ background: activeScene.splitTop.color || "#dc2626" }}>
                      <span className={styles.splitLabel}>{activeScene.splitTop.label}</span>
                      <div className={styles.splitText} data-testid="dopagaki-headline">{activeScene.splitTop.text}</div>
                    </div>
                    <div className={styles.vsBadge}>{activeScene.vsLabel || "VS"}</div>
                    <div className={`${styles.splitHalf} ${styles.splitBottomHalf}`} style={{ background: activeScene.splitBottom.color || "#2563eb" }}>
                      <span className={styles.splitLabel}>{activeScene.splitBottom.label}</span>
                      <div className={styles.splitText}>{activeScene.splitBottom.text}</div>
                      <p key={`tp-${sceneIndex}-${activeTelopIdx}`} className={styles.viralTelop} data-testid="dopagaki-caption" style={{ marginTop: 10 }}>
                        {renderStyledTelop(activeTelop?.text || "", activeScene.highlightWord)}
                      </p>
                    </div>
                  </div>
                ) : activeScene.layout === "discord-chat" && activeScene.chatMessages && activeScene.chatMessages.length > 0 ? (
                  <div className={styles.cameraRig} style={{ transform: cameraTransform }}>
                    <div className={styles.discordStage}>
                      <div className={styles.discordHeader}>
                        <span># {diary.channelName}</span>
                        <span className={styles.discordLivePill}>実録</span>
                      </div>
                      <div className={styles.discordList}>
                        {activeScene.chatMessages
                          .slice(0, Math.max(1, Math.ceil(Math.max(0.18, sceneP) * activeScene.chatMessages.length)))
                          .map((msg, mIdx) => (
                            <div key={mIdx} className={styles.discordMsg}>
                              <span className={styles.discordAvatar} style={{ background: msg.avatarColor || activeScene.accentColor }}>
                                {firstGrapheme(msg.author, "U")}
                              </span>
                              <div className={styles.discordBody}>
                                <div className={styles.discordAuthorRow}>
                                  <span className={styles.discordAuthor}>{msg.author}</span>
                                  {msg.time && <span className={styles.discordTime}>{msg.time}</span>}
                                </div>
                                <div className={styles.discordText}>{msg.text}</div>
                                {mIdx === 0 && (
                                  <div className={styles.discordReactions}>
                                    <span className={styles.discordReactPill}>👀 2</span>
                                    <span className={styles.discordReactPill}>草 3</span>
                                  </div>
                                )}
                              </div>
                            </div>
                          ))}
                      </div>
                    </div>
                    {renderViralTelopBlock(activeScene)}
                  </div>
                ) : activeScene.layout === "manga-panels" && activeScene.panels && activeScene.panels.length > 0 ? (
                  <div className={styles.cameraRig} style={{ transform: cameraTransform }}>
                    <div className={styles.mangaStrip}>
                      {activeScene.panels
                        .slice(0, Math.max(1, Math.ceil(Math.max(0.22, sceneP) * activeScene.panels.length)))
                        .map((pan, pIdx) => (
                          <div key={pIdx} className={styles.mangaPanel} style={{ background: pan.bgColor || "#ffffff" }}>
                            {pan.badge && <span className={styles.mangaPanelBadge}>{pan.badge}</span>}
                            <div className={styles.mangaPanelCaption}>{pan.caption}</div>
                          </div>
                        ))}
                    </div>
                    {renderViralTelopBlock(activeScene)}
                  </div>
                ) : activeScene.layout === "editorial-quote" ? (
                  <div className={styles.cameraRig} style={{ transform: cameraTransform }}>
                    <div className={styles.quoteStage}>
                      {safeSvg && (
                        <div className={styles.quoteSvgBg} data-testid="dopagaki-svg-stage" dangerouslySetInnerHTML={{ __html: safeSvg }} />
                      )}
                      <h2 className={styles.quoteBigText} data-testid="dopagaki-headline">
                        {activeScene.headline || activeTelop?.text}
                      </h2>
                      <p key={`tp-${sceneIndex}-${activeTelopIdx}`} className={styles.viralTelop} data-testid="dopagaki-caption">
                        {renderStyledTelop(activeTelop?.text || "", activeScene.highlightWord)}
                      </p>
                    </div>
                  </div>
                ) : (
                  <>
                    {activeScene.layout === "news-breaking" && (
                      <div className={styles.newsTickerTop}>
                        <span className={styles.newsTag}>{activeScene.kicker || "速報"}</span>
                        <span>{activeScene.headline || diary.title}</span>
                      </div>
                    )}
                    <div className={styles.cameraRig} style={{ transform: cameraTransform }}>
                      <div className={styles.artCardFrame}>
                        {activeScene.kicker && activeScene.layout !== "news-breaking" && (
                          <div className={styles.kickerBanner}>{activeScene.kicker}</div>
                        )}
                        <div className={styles.svgArtInner} data-testid="dopagaki-svg-stage" dangerouslySetInnerHTML={{ __html: safeSvg }} />
                        {activeScene.onomatopoeia && (
                          <div
                            className={styles.onomatopoeiaSticker}
                            style={{
                              opacity: showOnomatopoeia ? 1 : 0,
                              transform: showOnomatopoeia ? "rotate(11deg) scale(1)" : "rotate(-10deg) scale(0.4)",
                            }}
                          >
                            {activeScene.onomatopoeia}
                          </div>
                        )}
                      </div>
                      {renderViralTelopBlock(activeScene)}
                    </div>
                  </>
                )}
              </div>

              {/* Tap Center = Play / Pause */}
              <div className={styles.tapZones}>
                <button type="button" className={styles.tapZoneBtn} aria-label="前のシーン" onClick={() => jumpToScene(sceneIndex > 0 ? sceneIndex - 1 : 0)} />
                <button type="button" className={styles.tapZoneBtn} aria-label={paused ? "再生" : "一時停止"} data-testid="dopagaki-video-tap-zone" onClick={handleCenterTap} />
                <button
                  type="button"
                  className={styles.tapZoneBtn}
                  aria-label="次のシーン"
                  onClick={() => {
                    if (sceneIndex < scenes.length - 1) jumpToScene(sceneIndex + 1);
                    else if (index < total - 1) onAdvanceNextDiary();
                    else jumpToScene(0);
                  }}
                />
              </div>

              {likeBurstKey > 0 && (
                <div key={`lk-${likeBurstKey}`} className={styles.likeBurst} aria-hidden="true">
                  <span className="material-icons" style={{ fontSize: 64 }}>favorite</span>
                </div>
              )}

              {paused && (
                <div className={styles.pauseOverlay} aria-hidden="true" data-testid="dopagaki-pause-overlay">
                  <div className={styles.pauseBadge}>
                    <span className="material-icons" style={{ fontSize: 36, color: "#ffffff" }}>pause</span>
                  </div>
                  <span className={styles.pausePillText}>一時停止中 · タップで再生</span>
                </div>
              )}

              {!paused && resumeFlashKey > 0 && (
                <div key={`rf-${resumeFlashKey}`} className={styles.resumeFlash} aria-hidden="true">
                  <span className="material-icons" style={{ fontSize: 38, color: "#ffffff" }}>play_arrow</span>
                </div>
              )}

              {/* Bottom Channel & Real Views Info */}
              <div className={styles.bottomMeta}>
                <div className={styles.channelRow}>
                  <span className={styles.channelAvatar}>{firstGrapheme(diary.channelName, "日")}</span>
                  <span className={styles.channelHandle}>#{diary.channelName} · {diary.dateLabel || diary.date}</span>
                  <span className={styles.voiceBadge} data-testid="dopagaki-view-count">{formatViews(stats.views)}</span>
                </div>
                <div className={styles.shortTitleLine}>{entry.data.short.title}</div>
                <div className={styles.audioTickerRow}>
                  <span className={styles.beatBars} aria-hidden="true">
                    <span className={styles.beatBar} /><span className={styles.beatBar} /><span className={styles.beatBar} /><span className={styles.beatBar} />
                  </span>
                  {entry.data.short.bgmStyle && BGM_LABELS[entry.data.short.bgmStyle] && (
                    <span className={styles.bgmStyleTag}>{BGM_LABELS[entry.data.short.bgmStyle]}</span>
                  )}
                  {entry.data.short.tags.slice(0, 2).map((tag) => <span key={tag}>#{tag}</span>)}
                  <span>· {(videoTimeMs / 1000).toFixed(1)}s / {(totalDurationMs / 1000).toFixed(1)}s</span>
                </div>
              </div>

              <div className={styles.ytBottomScrubber} aria-hidden="true">
                <div className={styles.ytBottomScrubberFill} style={{ width: `${totalProgressPct}%` }} />
              </div>
            </div>
          )}
        </div>

        {actionRail}
      </div>
    </section>
  );
};

export const DopagakiShortsPlayer: React.FC<DopagakiShortsPlayerProps> = ({
  guildId,
  guildName,
  diaries,
  initialIndex = 0,
  onClose,
  onOpenOriginalDiary,
}) => {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [subView, setSubView] = useState<"player" | "grid">("player");
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [catalog, setCatalog] = useState<Record<string, DopagakiCatalogEntry>>({});
  const [statsMap, setStatsMap] = useState<Record<string, DopagakiShortStats>>({});
  const [entries, setEntries] = useState<Record<string, ShortEntryState>>({});
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadPct, setDownloadPct] = useState<number>(0);

  const [activeIndex, setActiveIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [soundEnabled, setSoundEnabled] = useState(() => dopagakiAudio.isEnabled());

  const [gridQuery, setGridQuery] = useState("");
  const [gridChannel, setGridChannel] = useState("");
  const [onlyGenerated, setOnlyGenerated] = useState(true);
  const [gridSort, setGridSort] = useState<"newest" | "oldest">("newest");

  const requestedRef = useRef<Set<string>>(new Set());
  const viewedSessionRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef(false);

  const speed = SPEED_OPTIONS[speedIdx] ?? 1;

  useEffect(() => () => dopagakiAudio.stopBgm(), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/library/${encodeURIComponent(guildId)}/shorts-catalog`, { credentials: "include" });
        if (!res.ok) return;
        const body = (await res.json()) as { catalog?: Record<string, DopagakiCatalogEntry> };
        if (!cancelled && body.catalog) {
          setCatalog(body.catalog);
          const initStats: Record<string, DopagakiShortStats> = {};
          for (const [id, entry] of Object.entries(body.catalog)) {
            initStats[id] = { views: entry.views ?? 0, likes: entry.likes ?? 0, liked: Boolean(entry.liked) };
          }
          setStatsMap(initStats);
        }
      } catch {
        // Non-fatal
      } finally {
        if (!cancelled) setCatalogLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [guildId]);

  const generatedDiaries = useMemo(() => diaries.filter((d) => Boolean(catalog[d.id])), [diaries, catalog]);

  useEffect(() => {
    if (!catalogLoaded || initializedRef.current) return;
    initializedRef.current = true;
    const preferredDiary = diaries[initialIndex];
    if (preferredDiary && catalog[preferredDiary.id]) {
      const idxInGen = generatedDiaries.findIndex((d) => d.id === preferredDiary.id);
      if (idxInGen >= 0) setActiveIndex(idxInGen);
    }
  }, [catalogLoaded, diaries, initialIndex, catalog, generatedDiaries]);

  const fetchShort = useCallback(
    async (diary: LibraryDiary) => {
      if (!diary) return;
      const key = diary.id;
      if (requestedRef.current.has(key)) return;
      requestedRef.current.add(key);

      setEntries((prev) => ({ ...prev, [key]: { status: "loading" } }));
      try {
        const url = `/api/library/${encodeURIComponent(guildId)}/shorts/${encodeURIComponent(diary.id)}`;
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        const payload = (await res.json()) as DopagakiShortRecord;
        setEntries((prev) => ({ ...prev, [key]: { status: "ready", data: payload } }));
        if (payload.stats) setStatsMap((prev) => ({ ...prev, [key]: payload.stats! }));
      } catch (err) {
        requestedRef.current.delete(key);
        setEntries((prev) => ({
          ...prev,
          [key]: { status: "error", error: err instanceof Error ? err.message : "読み込みに失敗しました" },
        }));
      }
    },
    [guildId],
  );

  useEffect(() => {
    if (subView !== "player" || !catalogLoaded) return;
    const current = generatedDiaries[activeIndex];
    if (current) void fetchShort(current);
  }, [subView, catalogLoaded, activeIndex, generatedDiaries, fetchShort]);

  useEffect(() => {
    if (subView !== "player" || !catalogLoaded) return;
    const current = generatedDiaries[activeIndex];
    if (!current || entries[current.id]?.status !== "ready") return;
    if (viewedSessionRef.current.has(current.id)) return;
    viewedSessionRef.current.add(current.id);

    fetch(`/api/library/${encodeURIComponent(guildId)}/shorts/${encodeURIComponent(current.id)}/view`, {
      method: "POST",
      credentials: "include",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((s: DopagakiShortStats | null) => {
        if (!s) return;
        setStatsMap((prev) => ({ ...prev, [current.id]: s }));
        setCatalog((prev) =>
          prev[current.id]
            ? { ...prev, [current.id]: { ...prev[current.id], views: s.views, likes: s.likes, liked: s.liked } }
            : prev,
        );
      })
      .catch(() => undefined);
  }, [subView, catalogLoaded, activeIndex, generatedDiaries, entries, guildId]);

  const handleToggleLike = useCallback(
    async (diaryId: string) => {
      try {
        const res = await fetch(
          `/api/library/${encodeURIComponent(guildId)}/shorts/${encodeURIComponent(diaryId)}/like`,
          { method: "POST", credentials: "include" },
        );
        if (!res.ok) return;
        const s = (await res.json()) as DopagakiShortStats;
        setStatsMap((prev) => ({ ...prev, [diaryId]: s }));
        setCatalog((prev) =>
          prev[diaryId]
            ? { ...prev, [diaryId]: { ...prev[diaryId], views: s.views, likes: s.likes, liked: s.liked } }
            : prev,
        );
      } catch {}
    },
    [guildId],
  );

  const handleDownloadMp4 = useCallback(
    async (diary: LibraryDiary) => {
      if (downloadingId) return;
      const rec = entries[diary.id]?.data;
      if (!rec) return;
      setDownloadingId(diary.id);
      setDownloadPct(1);
      try {
        const { blob, filename } = rec.short.renderMode === "canvas-program" ? await exportCanvasProgramOnDevice(rec, (pct) => setDownloadPct(pct)) : await recordShortOnDevice(rec, (pct) => setDownloadPct(pct));
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 10000);
      } catch {
      } finally {
        setDownloadingId(null);
        setDownloadPct(0);
      }
    },
    [downloadingId, entries],
  );

  useEffect(() => {
    if (subView !== "player" || !scrollerRef.current) return;
    const target = scrollerRef.current.querySelector<HTMLElement>(`[data-slide-index="${activeIndex}"]`);
    target?.scrollIntoView({ behavior: "auto" });
  }, [subView]);

  useEffect(() => {
    if (subView !== "player") return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const observer = new IntersectionObserver(
      (obsEntries) => {
        for (const item of obsEntries) {
          if (item.isIntersecting && item.intersectionRatio >= 0.6) {
            const idx = Number((item.target as HTMLElement).dataset.slideIndex);
            if (Number.isFinite(idx)) setActiveIndex(idx);
          }
        }
      },
      { root: scroller, threshold: 0.65 },
    );
    const nodes = scroller.querySelectorAll("[data-slide-index]");
    nodes.forEach((n) => observer.observe(n));
    return () => observer.disconnect();
  }, [subView, generatedDiaries.length]);

  const scrollToIndex = useCallback(
    (nextIdx: number) => {
      const clamped = Math.max(0, Math.min(generatedDiaries.length - 1, nextIdx));
      const scroller = scrollerRef.current;
      if (!scroller) { setActiveIndex(clamped); return; }
      const target = scroller.querySelector<HTMLElement>(`[data-slide-index="${clamped}"]`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth" });
        setActiveIndex(clamped);
      }
    },
    [generatedDiaries.length],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea") return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (subView === "grid") setSubView("player");
        else onClose();
      } else if (subView === "player" && e.key === "ArrowDown") {
        e.preventDefault();
        scrollToIndex(activeIndex + 1);
      } else if (subView === "player" && e.key === "ArrowUp") {
        e.preventDefault();
        scrollToIndex(activeIndex - 1);
      } else if (subView === "player" && e.key === " ") {
        e.preventDefault();
        setPaused((p) => !p);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [subView, activeIndex, onClose, scrollToIndex]);

  const handleToggleSound = useCallback(() => setSoundEnabled((prev) => dopagakiAudio.setEnabled(!prev)), []);
  const handleCycleSpeed = useCallback(() => setSpeedIdx((prev) => (prev + 1) % SPEED_OPTIONS.length), []);

  const channelList = useMemo(() => {
    const source = onlyGenerated ? generatedDiaries : diaries;
    const counts = new Map<string, number>();
    for (const d of source) counts.set(d.channelName, (counts.get(d.channelName) || 0) + 1);
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  }, [onlyGenerated, generatedDiaries, diaries]);

  const filteredGridItems = useMemo(() => {
    const q = gridQuery.trim().toLowerCase();
    const list = diaries
      .map((diary) => ({ diary, cat: catalog[diary.id], genIdx: generatedDiaries.findIndex((g) => g.id === diary.id) }))
      .filter(({ diary, cat }) => {
        if (onlyGenerated && !cat) return false;
        if (gridChannel && diary.channelName !== gridChannel) return false;
        if (!q) return true;
        return [diary.title, diary.channelName, diary.date, diary.dateLabel, diary.excerpt, cat?.title || "", cat?.thumbnail?.title || "", cat?.hookLine || "", ...(cat?.tags || [])]
          .join(" ")
          .toLowerCase()
          .includes(q);
      });
    return gridSort === "oldest" ? [...list].reverse() : list;
  }, [diaries, catalog, generatedDiaries, gridQuery, gridChannel, onlyGenerated, gridSort]);

  return (
    <div className={styles.shell} data-testid="dopagaki-shorts-player" role="dialog" aria-label={`${guildName} ドパガキモード`}>
      <header className={styles.topBar}>
        <div className={styles.topBarInner}>
          <div className={styles.topLeft}>
            <button type="button" className={styles.backBtn} onClick={() => { dopagakiAudio.stopBgm(); onClose(); }} data-testid="dopagaki-close-btn">
              <span className="material-icons-outlined" style={{ fontSize: 18 }}>arrow_back</span>
              <span className={styles.backBtnText}>書庫へ戻る</span>
            </button>

            <div className={styles.brandGroup}>
              <span className={styles.ytShortsMark} aria-hidden="true">
                <span className="material-icons" style={{ fontSize: 18 }}>bolt</span>
              </span>
              <div className={styles.brandText}>
                <span className={styles.brandTitle}>{guildName} · Shorts</span>
                <span className={styles.brandSub}>
                  {subView === "player"
                    ? generatedDiaries.length > 0 ? `${activeIndex + 1} / ${generatedDiaries.length} 本（生成済）` : "生成済みショート待機中"
                    : `ショート一覧・検索 (${filteredGridItems.length} 件)`}
                </span>
              </div>
            </div>
          </div>

          <div className={styles.modeTabs} role="tablist" aria-label="ドパガキ表示切替">
            <button
              type="button"
              role="tab"
              aria-selected={subView === "player"}
              className={`${styles.modeTabBtn} ${subView === "player" ? styles.modeTabActive : ""}`}
              onClick={() => { dopagakiAudio.unlock(); setSubView("player"); }}
              data-testid="dopagaki-tab-player"
            >
              <span className={`material-icons-outlined ${subView === "player" ? styles.modeTabActiveIcon : ""}`} style={{ fontSize: 17 }}>smart_display</span>
              <span>ショート再生</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === "grid"}
              className={`${styles.modeTabBtn} ${subView === "grid" ? styles.modeTabActive : ""}`}
              onClick={() => { dopagakiAudio.stopBgm(); setSubView("grid"); }}
              data-testid="dopagaki-tab-grid"
            >
              <span className={`material-icons-outlined ${subView === "grid" ? styles.modeTabActiveIcon : ""}`} style={{ fontSize: 17 }}>grid_view</span>
              <span>一覧・検索</span>
            </button>
          </div>
        </div>
      </header>

      {subView === "grid" ? (
        <div className={styles.gridScroll} data-testid="dopagaki-grid-view">
          <div className={styles.gridContainer}>
            <div className={styles.searchBarRow}>
              <div className={styles.searchInputWrap}>
                <span className={`material-icons-outlined ${styles.searchIcon}`} aria-hidden="true">search</span>
                <input
                  type="search"
                  className={styles.searchInput}
                  placeholder="ショート動画・タグ・チャンネルを検索…"
                  aria-label="ショート動画を検索"
                  data-testid="dopagaki-grid-search-input"
                  value={gridQuery}
                  onChange={(e) => setGridQuery(e.target.value)}
                />
                {gridQuery && (
                  <button type="button" className={styles.searchClearBtn} onClick={() => setGridQuery("")} aria-label="検索をクリア">
                    <span className="material-icons-outlined" style={{ fontSize: 16 }}>close</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                className={`${styles.filterControlBtn} ${onlyGenerated ? styles.filterControlBtnActive : ""}`}
                onClick={() => { setOnlyGenerated((v) => !v); setGridChannel(""); }}
                data-testid="dopagaki-only-generated-btn"
              >
                <span className="material-icons-outlined" style={{ fontSize: 16 }}>smart_display</span>
                <span>生成済のみ ({generatedDiaries.length})</span>
              </button>

              <button type="button" className={styles.filterControlBtn} onClick={() => setGridSort((s) => (s === "newest" ? "oldest" : "newest"))}>
                <span className="material-icons-outlined" style={{ fontSize: 16 }}>swap_vert</span>
                <span>{gridSort === "newest" ? "新しい順" : "古い順"}</span>
              </button>
            </div>

            <div className={styles.chipRail} role="tablist" aria-label="チャンネル絞り込み">
              <button type="button" className={`${styles.channelChipBtn} ${!gridChannel ? styles.channelChipActive : ""}`} onClick={() => setGridChannel("")}>
                すべて ({onlyGenerated ? generatedDiaries.length : diaries.length})
              </button>
              {channelList.map((ch) => (
                <button
                  key={ch.name}
                  type="button"
                  className={`${styles.channelChipBtn} ${gridChannel === ch.name ? styles.channelChipActive : ""}`}
                  onClick={() => setGridChannel((cur) => (cur === ch.name ? "" : ch.name))}
                >
                  #{ch.name} ({ch.count})
                </button>
              ))}
            </div>

            <div className={styles.gridSummaryBar}>
              <span>表示中 {filteredGridItems.length} 本</span>
              <span>{onlyGenerated ? "生成済みの音声付きショート動画を表示しています" : "未生成の日記はタップで元の日記を開きます"}</span>
            </div>

            <div className={styles.shortsGrid} data-testid="dopagaki-shorts-grid">
              {filteredGridItems.slice(0, 80).map(({ diary, cat, genIdx }, i) => {
                const ed = buildEditorialCoverForDiary(diary, i);
                const bgStart = cat?.thumbnail.bgStart || ed.theme.bgStart;
                const bgEnd = cat?.thumbnail.bgEnd || ed.theme.bgEnd;
                const accent = cat?.thumbnail.accentColor || ed.theme.accent;
                const darkCard = isDarkHex(bgStart);
                const coverTitle = cat?.thumbnail.title || displayDiaryTitle(diary);
                const coverSub = cat?.thumbnail.subtitle || `${diary.dateLabel || diary.date}`;
                const badge = cat?.thumbnail.badge || ed.topicTag;
                const thumbSvg = cat?.thumbnail.svgArt ? sanitizeClientSvg(cat.thumbnail.svgArt, `gc_${i}`) : ed.svg;
                const isTallSvg = thumbSvg.includes('viewBox="0 0 360 640"');
                const thumbPngUrl = cat?.thumbnail?.thumbUrl || "";
                const isBespokeArtThumb = Boolean(thumbPngUrl) || (isTallSvg && (thumbSvg.includes("<text") || (thumbSvg.match(/<(path|circle|rect|ellipse|polygon)/g) || []).length >= 16));
                const st = statsMap[diary.id] ?? { views: cat?.views ?? 0, likes: cat?.likes ?? 0, liked: Boolean(cat?.liked) };

                return (
                  <button
                    key={diary.id}
                    type="button"
                    className={styles.shortCard}
                    data-testid={`dopagaki-thumb-card-${i}`}
                    onClick={() => {
                      if (cat && genIdx >= 0) {
                        dopagakiAudio.unlock();
                        setActiveIndex(genIdx);
                        setSubView("player");
                      } else {
                        onOpenOriginalDiary(diary);
                      }
                    }}
                  >
                    <div
                      className={styles.thumbFrame}
                      style={
                        {
                          "--th-bg-start": bgStart,
                          "--th-bg-end": bgEnd,
                          "--th-accent": accent,
                          "--th-accent-ink": accentInkFor(accent),
                        } as React.CSSProperties
                      }
                    >
                      <div className={`${styles.thumbTexture} ${darkCard ? styles.thumbTextureDark : styles.thumbTextureLight}`} aria-hidden="true" />
                      <div className={isTallSvg ? styles.thumbFullArtSvg : styles.thumbCenteredArtSvg} dangerouslySetInnerHTML={{ __html: thumbSvg }} />

                      <div className={styles.thumbTopRow}>
                        <span className={styles.thumbBadge}>{badge}</span>
                        <span className={styles.thumbStatusChip}>
                          {cat ? <span>{cat.hasAudio ? "🎙 " : ""}{Math.round(cat.totalDurationSec)}秒</span> : <span>未生成</span>}
                        </span>
                      </div>

                      <div className={styles.thumbTitleScrim}>
                        <span className={styles.thumbCoverTitle}>{coverTitle}</span>
                        <span className={styles.thumbCoverSub}>{coverSub}</span>
                      </div>
                    </div>

                    <div className={styles.thumbCardInfo}>
                      <span className={styles.thumbCardTitle}>{cat?.title || displayDiaryTitle(diary)}</span>
                      <span className={styles.thumbCardMeta}>
                        {cat ? formatViews(st.views) : `#${diary.channelName}`} · {diary.dateLabel || diary.date}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className={styles.playerStageWrap}>
          {!catalogLoaded ? (
            <div className={styles.centerState}>
              <div className={styles.loadingOrb} />
              <h2 className={styles.stateTitle}>生成済みショートを読み込み中…</h2>
            </div>
          ) : generatedDiaries.length === 0 ? (
            <div className={styles.centerState}>
              <span className="material-icons-outlined" style={{ fontSize: 44, color: "#ff0033" }}>smart_display</span>
              <h2 className={styles.stateTitle}>まだ生成済みのショート動画がありません</h2>
              <p className={styles.stateSub}>裏側の生成ツールで動画を作成すると、ここに自動で表示されます。</p>
              <div className={styles.stateBtnRow}>
                <button type="button" className={styles.statePrimaryBtn} onClick={onClose}>書庫へ戻る</button>
              </div>
            </div>
          ) : (
            <>
              <div className={styles.desktopNavRail}>
                <button type="button" className={styles.desktopNavBtn} aria-label="前の日記ショート" disabled={activeIndex <= 0} onClick={() => scrollToIndex(activeIndex - 1)} data-testid="dopagaki-prev-diary-btn">
                  <span className="material-icons">keyboard_arrow_up</span>
                </button>
                <button type="button" className={styles.desktopNavBtn} aria-label="次の日記ショート" disabled={activeIndex >= generatedDiaries.length - 1} onClick={() => scrollToIndex(activeIndex + 1)} data-testid="dopagaki-next-diary-btn">
                  <span className="material-icons">keyboard_arrow_down</span>
                </button>
              </div>

              <div ref={scrollerRef} className={styles.feedScroller} data-testid="dopagaki-feed">
                {generatedDiaries.map((diary, idx) => {
                  const isNear = Math.abs(idx - activeIndex) <= 2;
                  if (!isNear) {
                    return (
                      <section key={diary.id} className={styles.slideOuter} data-slide-index={idx}>
                        <div className={styles.shortsUnit}><div className={styles.videoFrame} /></div>
                      </section>
                    );
                  }
                  const entry = entries[diary.id] ?? { status: "idle" as const };
                  const st = statsMap[diary.id] ?? { views: catalog[diary.id]?.views ?? 0, likes: catalog[diary.id]?.likes ?? 0, liked: Boolean(catalog[diary.id]?.liked) };
                  return (
                    <ShortSlide
                      key={diary.id}
                      guildId={guildId}
                      diary={diary}
                      index={idx}
                      total={generatedDiaries.length}
                      isActive={idx === activeIndex}
                      entry={entry}
                      stats={st}
                      paused={paused}
                      speed={speed}
                      soundEnabled={soundEnabled}
                      downloading={downloadingId === diary.id}
                      downloadPct={downloadingId === diary.id ? downloadPct : 0}
                      onTogglePause={() => setPaused((p) => !p)}
                      onToggleSound={handleToggleSound}
                      onCycleSpeed={handleCycleSpeed}
                      onToggleLike={() => void handleToggleLike(diary.id)}
                      onDownloadMp4={() => void handleDownloadMp4(diary)}
                      onRetry={() => { requestedRef.current.delete(diary.id); void fetchShort(diary); }}
                      onOpenOriginal={() => { dopagakiAudio.stopBgm(); setPaused(true); onOpenOriginalDiary(diary); }}
                      onAdvanceNextDiary={() => scrollToIndex(idx + 1)}
                    />
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default DopagakiShortsPlayer;
