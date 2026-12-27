// On-device (client-side) 9:16 video + narration audio exporter using Canvas + MediaRecorder
// Zero server CPU / FFmpeg load: renders the exact free-layout scenes + neural voice audio on the user's device!

import { sanitizeClientSvg } from "./svgSanitizer";
import type { DopagakiScene, DopagakiShortRecord } from "./types";

function loadSvgImage(rawSvg: string, idPrefix: string): Promise<HTMLImageElement | null> {
  const clean = sanitizeClientSvg(rawSvg, idPrefix);
  if (!clean) return Promise.resolve(null);
  return new Promise((resolve) => {
    const blob = new Blob([clean], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const chars = Array.from((text || "").trim());
  const lines: string[] = [];
  let cur = "";
  for (const ch of chars) {
    if (ctx.measureText(cur + ch).width > maxWidth && cur) {
      lines.push(cur);
      cur = ch;
      if (lines.length >= maxLines) break;
    } else {
      cur += ch;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.closePath();
}

function pickSupportedMime(): { mimeType: string; ext: string } {
  const candidates = [
    { mimeType: "video/mp4;codecs=avc1,mp4a.40.2", ext: "mp4" },
    { mimeType: "video/mp4", ext: "mp4" },
    { mimeType: "video/webm;codecs=vp9,opus", ext: "webm" },
    { mimeType: "video/webm;codecs=vp8,opus", ext: "webm" },
    { mimeType: "video/webm", ext: "webm" },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: "", ext: "webm" };
}

export async function recordShortOnDevice(
  record: DopagakiShortRecord,
  onProgress?: (pct: number) => void,
): Promise<{ blob: Blob; ext: string; filename: string }> {
  const W = 720;
  const H = 1280;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unsupported");

  const scenes = record.short.scenes;
  const images = await Promise.all(
    scenes.map((sc, i) => loadSvgImage(sc.svgArt, `rec_${i}`)),
  );

  // Build scene timeline windows
  let cursor = 0;
  const windows = scenes.map((sc) => {
    if (typeof sc.audioStartMs === "number" && typeof sc.audioEndMs === "number" && sc.audioEndMs > sc.audioStartMs) {
      return { startMs: sc.audioStartMs, endMs: sc.audioEndMs };
    }
    const startMs = cursor;
    cursor += Math.max(1800, sc.durationMs || 3400);
    return { startMs, endMs: cursor };
  });
  const totalMs = Math.max(
    record.audio?.totalDurationMs || 0,
    windows.length ? windows[windows.length - 1].endMs : 12000,
  );

  // Prepare real narration audio track via Web Audio API destination (zero server CPU!)
  let audioCtx: AudioContext | null = null;
  let audioSource: AudioBufferSourceNode | null = null;
  const tracks: MediaStreamTrack[] = [...canvas.captureStream(30).getVideoTracks()];

  if (record.audio?.ready && record.audio.url) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const resp = await fetch(record.audio.url, { credentials: "include" });
        if (resp.ok) {
          const arrBuf = await resp.arrayBuffer();
          const decoded = await audioCtx.decodeAudioData(arrBuf);
          const dest = audioCtx.createMediaStreamDestination();
          audioSource = audioCtx.createBufferSource();
          audioSource.buffer = decoded;
          audioSource.connect(dest);
          tracks.push(...dest.stream.getAudioTracks());
        }
      }
    } catch {
      // Proceed with video-only if audio decode fails
    }
  }

  const stream = new MediaStream(tracks);
  const { mimeType, ext } = pickSupportedMime();
  const chunks: BlobPart[] = [];
  const recorder = new MediaRecorder(
    stream,
    mimeType ? { mimeType, videoBitsPerSecond: 3_000_000 } : { videoBitsPerSecond: 3_000_000 },
  );

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const donePromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || "video/webm" }));
    recorder.onerror = (e) => reject(e);
  });

  const drawSceneFrame = (sc: DopagakiScene, img: HTMLImageElement | null, scIdx: number, p: number, nowMs: number) => {
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, sc.bgStart || "#faf4e8");
    grad.addColorStop(1, sc.bgEnd || "#f3e6ce");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // Subtle animated halftone dots
    const drift = (nowMs * 0.02) % 28;
    ctx.fillStyle = "rgba(24,24,27,0.065)";
    for (let y = -28; y < H + 28; y += 28) {
      for (let x = -28; x < W + 28; x += 28) {
        ctx.beginPath();
        ctx.arc(x + drift, y + drift * 0.6, 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const layout = sc.layout || "comic-card";
    const zoom = 1 + (scIdx % 2 === 0 ? p * 0.06 : (1 - p) * 0.06);

    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-W / 2, -H / 2);

    if ((record.short.renderMode === "freeform-studio" || layout === "full-canvas") && img) {
      ctx.drawImage(img, 0, 0, W, H);
    } else if (layout === "split-vs" && sc.splitTop && sc.splitBottom) {
      ctx.fillStyle = sc.splitTop.color || "#dc2626";
      ctx.fillRect(0, 0, W, H * 0.49);
      ctx.fillStyle = sc.splitBottom.color || "#2563eb";
      ctx.fillRect(0, H * 0.51, W, H * 0.49);
      ctx.fillStyle = "#18181b";
      ctx.fillRect(0, H * 0.49, W, H * 0.02);

      ctx.fillStyle = "#ffffff";
      ctx.font = "900 44px 'Noto Sans JP', sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(sc.splitTop.label, W / 2, 260);
      ctx.font = "800 32px 'Noto Sans JP', sans-serif";
      wrapText(ctx, sc.splitTop.text, 580, 3).forEach((l, i) => ctx.fillText(l, W / 2, 330 + i * 44));

      ctx.font = "900 44px 'Noto Sans JP', sans-serif";
      ctx.fillText(sc.splitBottom.label, W / 2, 820);
      ctx.font = "800 32px 'Noto Sans JP', sans-serif";
      wrapText(ctx, sc.splitBottom.text, 580, 3).forEach((l, i) => ctx.fillText(l, W / 2, 890 + i * 44));

      // Center VS badge
      ctx.fillStyle = "#fde047";
      ctx.beginPath();
      ctx.arc(W / 2, H / 2, 58, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 7;
      ctx.strokeStyle = "#18181b";
      ctx.stroke();
      ctx.fillStyle = "#18181b";
      ctx.font = "900 40px 'Noto Sans JP', sans-serif";
      ctx.fillText(sc.vsLabel || "VS", W / 2, H / 2 + 14);
    } else if (layout === "discord-chat" && sc.chatMessages?.length) {
      ctx.fillStyle = "#2b2d31";
      drawRoundedRect(ctx, 44, 180, W - 88, 660, 26);
      ctx.fill();
      const visibleCount = Math.max(1, Math.ceil(p * sc.chatMessages.length));
      sc.chatMessages.slice(0, visibleCount).forEach((m, i) => {
        const y = 240 + i * 118;
        ctx.fillStyle = m.avatarColor || sc.accentColor || "#5865f2";
        ctx.beginPath();
        ctx.arc(102, y + 26, 26, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = "left";
        ctx.fillStyle = "#ffffff";
        ctx.font = "800 24px 'Noto Sans JP', sans-serif";
        ctx.fillText(m.author, 144, y + 18);
        ctx.fillStyle = "#dbdee1";
        ctx.font = "600 24px 'Noto Sans JP', sans-serif";
        wrapText(ctx, m.text, 480, 2).forEach((l, li) => ctx.fillText(l, 144, y + 54 + li * 30));
      });
    } else if (layout === "editorial-quote") {
      if (img) {
        ctx.globalAlpha = 0.22;
        ctx.drawImage(img, 140, 220, 440, 440);
        ctx.globalAlpha = 1;
      }
      ctx.textAlign = "center";
      ctx.fillStyle = sc.textColor || "#18181b";
      ctx.font = "900 54px 'Noto Sans JP', sans-serif";
      wrapText(ctx, sc.headline || sc.narration, 600, 4).forEach((l, i) => ctx.fillText(l, W / 2, 460 + i * 74));
    } else {
      // Comic-card / manga-panels / news-breaking
      ctx.fillStyle = "#ffffff";
      drawRoundedRect(ctx, 100, 210, 520, 480, 30);
      ctx.fill();
      ctx.lineWidth = 7;
      ctx.strokeStyle = "#18181b";
      ctx.stroke();
      if (img) ctx.drawImage(img, 140, 235, 440, 430);
    }
    ctx.restore();

    // Headline + Live Karaoke Caption overlay
    if (layout !== "editorial-quote" && sc.headline && sc.textPosition !== "none") {
      const hy = sc.textPosition === "top" ? 210 : 810;
      ctx.textAlign = "center";
      ctx.font = "900 46px 'Noto Sans JP', sans-serif";
      ctx.lineWidth = 10;
      ctx.strokeStyle = "#18181b";
      ctx.fillStyle = "#ffffff";
      wrapText(ctx, sc.headline, 620, 2).forEach((l, i) => {
        ctx.strokeText(l, W / 2, hy + i * 58);
        ctx.fillText(l, W / 2, hy + i * 58);
      });
    }

    // Active spoken caption pill
    const activeCueText =
      sc.cues?.find((c) => nowMs >= c.startMs - 80 && nowMs <= c.endMs + 80)?.text ||
      sc.narration ||
      sc.caption;
    if (activeCueText) {
      ctx.font = "800 28px 'Noto Sans JP', sans-serif";
      const lines = wrapText(ctx, activeCueText, 580, 3);
      const boxH = Math.max(76, lines.length * 38 + 30);
      const boxY = 930;
      ctx.fillStyle = "rgba(24,24,27,0.9)";
      drawRoundedRect(ctx, 52, boxY, W - 104, boxH, 18);
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      ctx.fillStyle = "#fde047";
      ctx.textAlign = "center";
      lines.forEach((l, i) => ctx.fillText(l, W / 2, boxY + 42 + i * 38));
    }

    // Bottom YouTube Shorts red progress bar
    ctx.fillStyle = "rgba(24,24,27,0.3)";
    ctx.fillRect(0, H - 10, W, 10);
    ctx.fillStyle = "#ff0033";
    ctx.fillRect(0, H - 10, Math.round((W * nowMs) / Math.max(1, totalMs)), 10);
  };

  recorder.start(250);
  if (audioSource && audioCtx) {
    if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => undefined);
    audioSource.start(0);
  }

  const startTs = performance.now();
  await new Promise<void>((resolve) => {
    const loop = () => {
      const elapsed = performance.now() - startTs;
      const clamped = Math.min(totalMs, elapsed);
      onProgress?.(Math.min(99, Math.round((clamped / Math.max(1, totalMs)) * 100)));

      let idx = 0;
      for (let i = 0; i < windows.length; i++) {
        if (clamped >= windows[i].startMs) idx = i;
      }
      const win = windows[idx] || { startMs: 0, endMs: totalMs };
      const p = Math.max(0, Math.min(1, (clamped - win.startMs) / Math.max(1, win.endMs - win.startMs)));
      drawSceneFrame(scenes[idx], images[idx], idx, p, clamped);

      if (elapsed >= totalMs) {
        resolve();
        return;
      }
      window.requestAnimationFrame(loop);
    };
    window.requestAnimationFrame(loop);
  });

  onProgress?.(100);
  if (audioSource) {
    try { audioSource.stop(); } catch {}
  }
  recorder.stop();
  const blob = await donePromise;
  if (audioCtx) {
    audioCtx.close().catch(() => undefined);
  }
  tracks.forEach((t) => t.stop());

  const safeTitle = (record.short.title || record.diaryMeta.date).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 48);
  return { blob, ext, filename: `${safeTitle}.${ext}` };
}
