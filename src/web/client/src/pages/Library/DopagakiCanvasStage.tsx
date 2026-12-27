import React, { useEffect, useMemo, useRef } from "react";
import type { DopagakiScene, DopagakiShortRecord } from "./types";

const CLIENT_FX_JS = `
const fx = {
  clamp(v, a, b) { return Math.max(a, Math.min(b, v)); },
  lerp(a, b, t) { return a + (b - a) * t; },
  easeOut(t) { const x = Math.max(0, Math.min(1, t)); return 1 - Math.pow(1 - x, 3); },
  easeInOut(t) { const x = Math.max(0, Math.min(1, t)); return x < 0.5 ? 4*x*x*x : 1 - Math.pow(-2*x + 2, 3)/2; },
  easeBack(t) { const x = Math.max(0, Math.min(1, t)); const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); },
  rand(seed) { const s = Math.sin(seed * 12.9898 + 78.233) * 43758.5453; return s - Math.floor(s); },
  roundRect(ctx, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r || 0, Math.abs(w) / 2, Math.abs(h) / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  },
  glow(ctx, x, y, r, color, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha == null ? 0.5 : alpha;
    const g = ctx.createRadialGradient(x, y, 0, x, y, Math.max(1, r));
    g.addColorStop(0, color);
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(1, r), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  },
  speedLines(ctx, cx, cy, count, color, alpha, rot) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot || 0);
    ctx.fillStyle = color || "#ffffff";
    ctx.globalAlpha = alpha == null ? 0.25 : alpha;
    const n = Math.min(96, Math.max(8, count || 40));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const w = 0.015 + fx.rand(i * 19.3) * 0.032;
      const r0 = 110 + fx.rand(i * 7.1) * 85;
      const r1 = 520;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a - w) * r1, Math.sin(a - w) * r1);
      ctx.lineTo(Math.cos(a + w) * r1, Math.sin(a + w) * r1);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  },
  wrapText(ctx, text, x, y, maxW, lineH, opts) {
    const o = opts || {};
    const str = String(text || "");
    const lines = [];
    let cur = "";
    for (const ch of Array.from(str)) {
      if (ch === "\\n") { lines.push(cur); cur = ""; continue; }
      if (ctx.measureText(cur + ch).width > maxW && cur) {
        lines.push(cur);
        cur = ch;
        if (o.maxLines && lines.length >= o.maxLines) break;
      } else {
        cur += ch;
      }
    }
    if (cur && (!o.maxLines || lines.length < o.maxLines)) lines.push(cur);
    ctx.save();
    if (o.align) ctx.textAlign = o.align;
    ctx.textBaseline = o.baseline || "alphabetic";
    ctx.lineJoin = "round";
    for (let i = 0; i < lines.length; i++) {
      const ly = y + i * lineH;
      if (o.stroke && o.strokeW) {
        ctx.lineWidth = o.strokeW;
        ctx.strokeStyle = o.stroke;
        ctx.strokeText(lines[i], x, ly);
      }
      if (o.fill) ctx.fillStyle = o.fill;
      ctx.fillText(lines[i], x, ly);
    }
    ctx.restore();
    return lines.length;
  },
  verticalText(ctx, text, x, y, stepY, opts) {
    const o = opts || {};
    const chars = Array.from(String(text || ""));
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (let i = 0; i < chars.length; i++) {
      const cy = y + i * stepY;
      const ch = chars[i] === "ー" || chars[i] === "―" ? "｜" : chars[i];
      if (o.stroke && o.strokeW) {
        ctx.lineWidth = o.strokeW;
        ctx.strokeStyle = o.stroke;
        ctx.strokeText(ch, x, cy);
      }
      if (o.fill) ctx.fillStyle = o.fill;
      ctx.fillText(ch, x, cy);
    }
    ctx.restore();
  },
};
`;

function buildSandboxHtml(scenes: DopagakiScene[], bpm: number, exportMode = false, canvasProgram?: string): string {
  const payload = JSON.stringify(
    scenes.map((s) => ({
      code: s.canvasCode || "",
      bg: s.bgStart || "#0f172a",
      transition: s.transition || "cut",
    })),
  ).replace(/<\/script/gi, "<\\/script");

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #090b12; }
  canvas { width: 100%; height: 100%; display: block; object-fit: cover; }
</style>
</head>
<body>
<canvas id="c" width="720" height="1280"></canvas>
<script>
"use strict";
const SCENES = ${payload};
const UNIFIED_PROGRAM = ${JSON.stringify(canvasProgram || "").replace(/<\/script/gi, "<\\/script")};
const DEFAULT_BPM = ${Math.max(80, Math.min(170, Number(bpm) || 124))};
const EXPORT_MODE = ${exportMode ? "true" : "false"};
${CLIENT_FX_JS}

const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
const W = 360, H = 640;

if (typeof ctx.roundRect !== "function") {
  ctx.roundRect = function(x, y, w, h, radii) {
    const r = Array.isArray(radii) ? (radii[0] || 0) : (Number(radii) || 0);
    fx.roundRect(this, x, y, w, h, r);
  };
}

let unifiedDrawScene = null;
if (UNIFIED_PROGRAM) {
  try {
    const factory = new Function("fx", '"use strict";\n' + UNIFIED_PROGRAM + '\nreturn typeof drawScene === "function" ? drawScene : null;');
    unifiedDrawScene = factory(fx);
  } catch (_) { unifiedDrawScene = null; }
}

// Compile scene renderers once inside isolated null-origin iframe
const compiled = SCENES.map((s) => {
  try {
    const fn = new Function("ctx", "W", "H", "t", "p", "beat", "cue", "fx",
      '"use strict";\\n' + s.code + '\\nif (typeof render === "function") { render(ctx, W, H, t, p, beat, cue, fx); }'
    );
    return { fn, bg: s.bg, transition: s.transition };
  } catch (e) {
    return { fn: null, bg: s.bg, transition: "cut" };
  }
});

let state = { sceneIndex: 0, t: 0, p: 0, bpm: DEFAULT_BPM, paused: false, cue: "", lastSyncPerf: performance.now(), sceneDurSec: 3 };

function drawFrameAt(sceneIdx, tSec, p, bpm, cue) {
  const sc = compiled[sceneIdx] || compiled[0];
  if (!sc) return;
  const beatPhase = ((tSec * (bpm / 60)) % 1 + 1) % 1;
  const beat = Math.pow(1 - beatPhase, 3);
  ctx.save();
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.fillStyle = sc.bg;
  ctx.fillRect(0, 0, W, H);
  // Subtle entrance punch on first 180ms of scene
  if (tSec < 0.18 && sc.transition === "zoom-punch") {
    const k = 1 + (1 - fx.easeOut(tSec / 0.18)) * 0.08;
    ctx.translate(W/2, H/2); ctx.scale(k, k); ctx.translate(-W/2, -H/2);
  }
  try {
    if (unifiedDrawScene) unifiedDrawScene(sceneIdx, ctx, W, H, tSec, fx.clamp(p, 0, 1), beat, cue || "", fx);
    else if (sc.fn) sc.fn(ctx, W, H, tSec, fx.clamp(p, 0, 1), beat, cue || "", fx);
  } catch (_) {}
  if (tSec < 0.12 && sc.transition === "flash") {
    ctx.fillStyle = "rgba(255,255,255," + ((1 - tSec / 0.12) * 0.65).toFixed(3) + ")";
    ctx.fillRect(0, 0, W, H);
  }
  ctx.restore();
}

window.addEventListener("message", async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "sync") {
    state.sceneIndex = msg.sceneIndex | 0;
    state.t = Number(msg.t) || 0;
    state.p = Number(msg.p) || 0;
    state.bpm = Number(msg.bpm) || DEFAULT_BPM;
    state.paused = Boolean(msg.paused);
    state.cue = String(msg.cue || "");
    state.sceneDurSec = Math.max(0.5, Number(msg.sceneDurSec) || 3);
    state.lastSyncPerf = performance.now();
    if (state.paused) {
      drawFrameAt(state.sceneIndex, state.t, state.p, state.bpm, state.cue);
    }
  } else if (msg.type === "export" && EXPORT_MODE) {
    try {
      const timeline = msg.timeline || [];
      const totalMs = Math.max(2000, Number(msg.totalMs) || 15000);
      const stream = canvas.captureStream(30);
      let audioCtx = null;
      let audioSrc = null;
      if (msg.audioBuffer && msg.audioBuffer.byteLength > 256) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const decoded = await audioCtx.decodeAudioData(msg.audioBuffer.slice(0));
        const dest = audioCtx.createMediaStreamDestination();
        audioSrc = audioCtx.createBufferSource();
        audioSrc.buffer = decoded;
        audioSrc.connect(dest);
        for (const tr of dest.stream.getAudioTracks()) stream.addTrack(tr);
      }
      const mimes = ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
      const mimeType = mimes.find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) || "";
      const ext = mimeType.includes("mp4") ? "mp4" : "webm";
      const rec = mimeType ? new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4500000 }) : new MediaRecorder(stream);
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      rec.onstop = () => {
        if (audioCtx) audioCtx.close().catch(() => {});
        const blob = new Blob(chunks, { type: mimeType || "video/webm" });
        window.parent.postMessage({ type: "export-done", blob, ext }, "*");
      };
      rec.start(250);
      if (audioSrc) audioSrc.start(0);
      const startPerf = performance.now();
      const step = () => {
        const elapsed = performance.now() - startPerf;
        let idx = timeline.length - 1;
        for (let i = 0; i < timeline.length; i++) {
          if (elapsed >= timeline[i].startMs && elapsed < timeline[i].endMs) { idx = i; break; }
        }
        const win = timeline[idx] || { startMs: 0, endMs: totalMs, cue: "" };
        const tSec = Math.max(0, (elapsed - win.startMs) / 1000);
        const p = fx.clamp((elapsed - win.startMs) / Math.max(1, win.endMs - win.startMs), 0, 1);
        drawFrameAt(idx, tSec, p, DEFAULT_BPM, win.cue || "");
        window.parent.postMessage({ type: "export-progress", pct: Math.min(99, Math.round((elapsed / totalMs) * 100)) }, "*");
        if (elapsed < totalMs) requestAnimationFrame(step);
        else { try { if (audioSrc) audioSrc.stop(); } catch (_) {} rec.stop(); }
      };
      requestAnimationFrame(step);
    } catch (err) {
      window.parent.postMessage({ type: "export-error", message: String(err && err.message || err) }, "*");
    }
  }
});

if (!EXPORT_MODE) {
  const loop = (now) => {
    if (!state.paused) {
      const dt = Math.min(0.25, Math.max(0, (now - state.lastSyncPerf) / 1000));
      const tCur = state.t + dt;
      const pCur = fx.clamp(state.p + dt / state.sceneDurSec, 0, 1);
      drawFrameAt(state.sceneIndex, tCur, pCur, state.bpm, state.cue);
    }
    requestAnimationFrame(loop);
  };
  drawFrameAt(0, 0.05, 0.02, DEFAULT_BPM, "");
  requestAnimationFrame(loop);
} else {
  window.parent.postMessage({ type: "export-ready" }, "*");
}
</script>
</body>
</html>`;
}

export const DopagakiCanvasStage: React.FC<{
  scenes: DopagakiScene[];
  canvasProgram?: string;
  bpm: number;
  sceneIndex: number;
  sceneTimeSec: number;
  sceneProgress: number;
  sceneDurSec: number;
  paused: boolean;
  cueText: string;
}> = ({ scenes, canvasProgram, bpm, sceneIndex, sceneTimeSec, sceneProgress, sceneDurSec, paused, cueText }) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const srcDoc = useMemo(() => buildSandboxHtml(scenes, bpm, false, canvasProgram), [scenes, canvasProgram, bpm]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      { type: "sync", sceneIndex, t: sceneTimeSec, p: sceneProgress, sceneDurSec, bpm, paused, cue: cueText },
      "*",
    );
  }, [sceneIndex, sceneTimeSec, sceneProgress, sceneDurSec, bpm, paused, cueText]);

  return (
    <iframe
      ref={iframeRef}
      title="AI Canvas2D Stage"
      sandbox="allow-scripts"
      srcDoc={srcDoc}
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        border: "none",
        pointerEvents: "none",
        display: "block",
      }}
      data-testid="dopagaki-canvas-stage"
    />
  );
};

export async function exportCanvasProgramOnDevice(
  record: DopagakiShortRecord,
  onProgress?: (pct: number) => void,
): Promise<{ blob: Blob; ext: string; filename: string }> {
  const scenes = record.short.scenes;
  let cursor = 0;
  const timeline = scenes.map((sc) => {
    const startMs = typeof sc.audioStartMs === "number" && sc.audioEndMs && sc.audioEndMs > sc.audioStartMs ? sc.audioStartMs : cursor;
    const endMs = typeof sc.audioEndMs === "number" && sc.audioEndMs > startMs ? sc.audioEndMs : startMs + Math.max(1800, sc.durationMs || 3000);
    cursor = endMs;
    return { startMs, endMs, cue: sc.headline || sc.narration.slice(0, 14) };
  });
  const totalMs = Math.max(record.audio?.totalDurationMs || 0, cursor, 3000);

  let audioBuffer: ArrayBuffer | null = null;
  if (record.audio?.ready && record.audio.url) {
    try {
      const res = await fetch(record.audio.url, { credentials: "include" });
      if (res.ok) audioBuffer = await res.arrayBuffer();
    } catch {
      audioBuffer = null;
    }
  }

  return new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.style.position = "fixed";
    iframe.style.left = "-9999px";
    iframe.style.width = "360px";
    iframe.style.height = "640px";
    iframe.style.opacity = "0";
    iframe.srcdoc = buildSandboxHtml(scenes, record.short.bpm || 124, true, record.short.canvasProgram);

    const cleanup = () => {
      window.removeEventListener("message", onMsg);
      iframe.remove();
    };

    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("export_timeout"));
    }, totalMs + 25000);

    const onMsg = (ev: MessageEvent) => {
      if (ev.source !== iframe.contentWindow) return;
      const d = ev.data;
      if (!d || typeof d !== "object") return;
      if (d.type === "export-ready") {
        iframe.contentWindow?.postMessage(
          { type: "export", timeline, totalMs, audioBuffer },
          "*",
          audioBuffer ? [audioBuffer] : [],
        );
      } else if (d.type === "export-progress") {
        onProgress?.(Number(d.pct) || 0);
      } else if (d.type === "export-done" && d.blob instanceof Blob) {
        window.clearTimeout(timer);
        cleanup();
        onProgress?.(100);
        const safeName = (record.short.title || "short").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
        resolve({ blob: d.blob, ext: String(d.ext || "webm"), filename: `${safeName}.${d.ext || "webm"}` });
      } else if (d.type === "export-error") {
        window.clearTimeout(timer);
        cleanup();
        reject(new Error(String(d.message || "export_failed")));
      }
    };

    window.addEventListener("message", onMsg);
    document.body.appendChild(iframe);
  });
}
