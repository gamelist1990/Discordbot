import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { Logger } from "../../utils/Logger.js";
import type { DopagakiScene, DopagakiShortRecord } from "./DopagakiShortsService.js";
import { audioFileExists } from "./DopagakiTtsService.js";

const inFlightExports = new Map<string, Promise<string>>();

export function dopagakiVideoFilePath(guildId: string, sourceHash: string): string {
    const safeHash = sourceHash.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(process.cwd(), "Database", "guilds", guildId, "dopagaki-video", `${safeHash}.mp4`);
}

function escapeXml(str: string): string {
    return (str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function wrapJapaneseLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
    const chars = Array.from((text || "").trim());
    const lines: string[] = [];
    for (let i = 0; i < chars.length && lines.length < maxLines; i += maxCharsPerLine) {
        lines.push(chars.slice(i, i + maxCharsPerLine).join(""));
    }
    return lines;
}

function accentInk(hex: string): string {
    const clean = (hex || "").replace("#", "");
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return "#ffffff";
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.56 ? "#18181b" : "#ffffff";
}

function isDarkHex(hex: string): boolean {
    const clean = (hex || "").replace("#", "");
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return false;
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.28;
}

function extractInnerSvgBody(svgArt: string): string {
    const m = (svgArt || "").match(/<svg[^>]*>([\s\S]*?)<\/svg>/i);
    return m ? m[1] : "";
}

function buildCompositeFrameSvg(
    record: DopagakiShortRecord,
    scene: DopagakiScene,
    sceneIndex: number,
    totalScenes: number,
): string {
    const W = 720;
    const H = 1280;
    const dark = isDarkHex(scene.bgStart);
    const panelBg = dark ? "#2b2d31" : "#ffffff";
    const panelBorder = dark ? "#4b4e57" : "#18181b";
    const dotColor = dark ? "rgba(255,255,255,0.09)" : "rgba(24,24,27,0.08)";
    const aInk = accentInk(scene.accentColor);
    const innerArt = extractInnerSvgBody(scene.svgArt);

    const headLines = wrapJapaneseLines(scene.headline, 12, 2);
    const capLines = wrapJapaneseLines(scene.narration || scene.caption, 18, 3);

    // Top progress segments
    const segGap = 8;
    const segTotalW = W - 48;
    const segW = Math.floor((segTotalW - segGap * (totalScenes - 1)) / totalScenes);
    const segRects = Array.from({ length: totalScenes }, (_, i) => {
        const x = 24 + i * (segW + segGap);
        const fill = i <= sceneIndex ? "#ff0033" : dark ? "rgba(255,255,255,0.25)" : "rgba(24,24,27,0.22)";
        return `<rect x="${x}" y="26" width="${segW}" height="8" rx="4" fill="${fill}"/>`;
    }).join("");

    const headY0 = 810;
    const headSvg = headLines
        .map(
            (line, i) => `
      <text x="360" y="${headY0 + i * 64}" text-anchor="middle" font-family="Noto Sans CJK JP, sans-serif" font-size="48" font-weight="900" fill="#18181b" stroke="#18181b" stroke-width="11" stroke-linejoin="round">${escapeXml(line)}</text>
      <text x="360" y="${headY0 + i * 64}" text-anchor="middle" font-family="Noto Sans CJK JP, sans-serif" font-size="48" font-weight="900" fill="#ffffff">${escapeXml(line)}</text>`,
        )
        .join("");

    const capBoxY = headY0 + headLines.length * 64 + 10;
    const capBoxH = Math.max(82, capLines.length * 40 + 34);
    const capSvg = capLines
        .map(
            (line, i) =>
                `<text x="360" y="${capBoxY + 46 + i * 40}" text-anchor="middle" font-family="Noto Sans CJK JP, sans-serif" font-size="27" font-weight="700" fill="#ffffff">${escapeXml(line)}</text>`,
        )
        .join("");

    const stamp = escapeXml(`${record.diaryMeta.date} · #${record.diaryMeta.channelName.slice(0, 14)}`);
    const titleShort = escapeXml(record.short.title.slice(0, 26));
    const kicker = escapeXml(scene.kicker || `#${sceneIndex + 1}`);
    const ono = escapeXml(scene.onomatopoeia || "");

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg_grad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${scene.bgStart}"/>
      <stop offset="100%" stop-color="${scene.bgEnd}"/>
    </linearGradient>
    <pattern id="halftone" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="12" cy="12" r="2.2" fill="${dotColor}"/>
    </pattern>
    <linearGradient id="btm_fade" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#121216" stop-opacity="0"/>
      <stop offset="100%" stop-color="#121216" stop-opacity="0.92"/>
    </linearGradient>
  </defs>

  <rect width="${W}" height="${H}" fill="url(#bg_grad)"/>
  <rect width="${W}" height="${H}" fill="url(#halftone)"/>
  ${segRects}

  <!-- Editorial Date / Channel Stamp -->
  <rect x="28" y="56" width="330" height="40" rx="10" fill="rgba(24,24,27,0.85)"/>
  <circle cx="48" cy="76" r="6" fill="#ff0033"/>
  <text x="64" y="83" font-family="Noto Sans CJK JP, sans-serif" font-size="19" font-weight="700" fill="#ffffff">${stamp}</text>

  <!-- Main Comic / Editorial Illustration Panel -->
  <rect x="116" y="216" width="500" height="480" rx="34" fill="#18181b" opacity="0.22"/>
  <rect x="106" y="206" width="500" height="480" rx="34" fill="${panelBg}" stroke="${panelBorder}" stroke-width="7"/>

  <!-- Embedded Qwen Custom SVG Art -->
  <svg x="146" y="236" width="420" height="420" viewBox="0 0 360 360">${innerArt}</svg>

  <!-- Kicker Pill -->
  <g transform="translate(128 184) rotate(-2)">
    <rect x="0" y="0" width="186" height="48" rx="12" fill="${scene.accentColor}" stroke="#18181b" stroke-width="5"/>
    <text x="93" y="33" text-anchor="middle" font-family="Noto Sans CJK JP, sans-serif" font-size="24" font-weight="900" fill="${aInk}">${kicker}</text>
  </g>

  ${
      ono
          ? `<g transform="translate(596 226) rotate(10)">
    <text x="0" y="0" text-anchor="middle" font-family="Noto Sans CJK JP, sans-serif" font-size="42" font-weight="900" fill="#18181b" stroke="#18181b" stroke-width="10" stroke-linejoin="round">${ono}</text>
    <text x="0" y="0" text-anchor="middle" font-family="Noto Sans CJK JP, sans-serif" font-size="42" font-weight="900" fill="#fde047">${ono}</text>
  </g>`
          : ""
  }

  <!-- Bold Japanese Headline -->
  ${headSvg}

  <!-- Subtitle Card -->
  <rect x="52" y="${capBoxY}" width="616" height="${capBoxH}" rx="20" fill="rgba(24,24,27,0.9)" stroke="#ffffff" stroke-width="3.5"/>
  ${capSvg}

  <!-- Bottom Shorts Meta Bar -->
  <rect x="0" y="1100" width="${W}" height="180" fill="url(#btm_fade)"/>
  <text x="34" y="1192" font-family="Noto Sans CJK JP, sans-serif" font-size="28" font-weight="900" fill="#ffffff">${titleShort}</text>
  <text x="34" y="1234" font-family="Noto Sans CJK JP, sans-serif" font-size="21" font-weight="700" fill="rgba(255,255,255,0.8)">${escapeXml(
      (record.short.tags || []).slice(0, 3).map((t) => `#${t}`).join("  "),
  )}</text>
  <rect x="0" y="1270" width="${Math.round((W * (sceneIndex + 1)) / totalScenes)}" height="10" fill="#ff0033"/>
</svg>`;
}

function runFfmpeg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("ffmpeg_timeout"));
        }, 90000);
        child.stderr.on("data", (d) => {
            stderr += d.toString();
        });
        child.on("error", (e) => {
            clearTimeout(timer);
            reject(e);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg_exit_${code}: ${stderr.slice(-400)}`));
        });
    });
}

export async function exportDopagakiShortMp4(record: DopagakiShortRecord): Promise<string> {
    const outPath = dopagakiVideoFilePath(record.guildId, record.sourceHash);
    try {
        const st = await fs.stat(outPath);
        if (st.size > 16384) return outPath;
    } catch {
        // Needs render
    }

    const key = `${record.guildId}:${record.sourceHash}`;
    const existing = inFlightExports.get(key);
    if (existing) return await existing;

    const job = (async () => {
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "dopagaki_mp4_"));
        try {
            const scenes = record.short.scenes;
            const audioPath = await audioFileExists(record.guildId, record.sourceHash);
            const fps = 30;
            const fadeSec = 0.28;

            const pngFiles: string[] = [];
            const durations: number[] = [];

            for (let i = 0; i < scenes.length; i++) {
                const sc = scenes[i];
                const frameSvg = buildCompositeFrameSvg(record, sc, i, scenes.length);
                const pngPath = path.join(tmpDir, `scene_${i}.png`);
                await sharp(Buffer.from(frameSvg, "utf-8"))
                    .resize(720, 1280)
                    .png({ compressionLevel: 6 })
                    .toFile(pngPath);
                pngFiles.push(pngPath);
                const durSec = Math.max(1.2, (sc.durationMs || 3200) / 1000);
                durations.push(durSec);
            }

            // Build animated zoompan clips per scene + smooth xfade transitions between scenes!
            const args: string[] = ["-y", "-v", "error"];
            for (let i = 0; i < pngFiles.length; i++) {
                // Slightly extend non-last scenes by fadeSec so xfade overlaps cleanly
                const clipDur = durations[i] + (i < pngFiles.length - 1 ? fadeSec : 0.15);
                args.push("-loop", "1", "-t", clipDur.toFixed(3), "-i", pngFiles[i]);
            }

            const hasAudio = Boolean(audioPath);
            if (hasAudio && audioPath) {
                args.push("-i", audioPath);
            }

            const filters: string[] = [];
            for (let i = 0; i < pngFiles.length; i++) {
                const clipDur = durations[i] + (i < pngFiles.length - 1 ? fadeSec : 0.15);
                const frames = Math.max(15, Math.round(clipDur * fps));
                // Smooth gentle Ken Burns motion (alternating subtle zoom-in and zoom-out)
                const zExpr = i % 2 === 0 ? "min(1.07,1+0.0007*on)" : "max(1.0,1.07-0.0007*on)";
                filters.push(
                    `[${i}:v]scale=720:1280,zoompan=z='${zExpr}':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=720x1280:fps=${fps},format=yuv420p,setsar=1[v${i}]`,
                );
            }

            let lastLabel = "v0";
            let offset = durations[0];
            for (let i = 1; i < pngFiles.length; i++) {
                const nextLabel = `vx${i}`;
                const tr = i % 3 === 0 ? "slideup" : i % 3 === 1 ? "fade" : "smoothleft";
                filters.push(
                    `[${lastLabel}][v${i}]xfade=transition=${tr}:duration=${fadeSec.toFixed(2)}:offset=${Math.max(0.2, offset).toFixed(3)}[${nextLabel}]`,
                );
                lastLabel = nextLabel;
                offset += durations[i];
            }

            const tmpOut = `${outPath}.tmp.${process.pid}.mp4`;
            args.push(
                "-filter_complex",
                filters.join(";"),
                "-map",
                `[${lastLabel}]`,
            );

            if (hasAudio) {
                args.push("-map", `${pngFiles.length}:a:0`, "-c:a", "aac", "-b:a", "128k", "-shortest");
            } else {
                args.push("-an");
            }

            args.push(
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "23",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                tmpOut,
            );

            await runFfmpeg(args);
            await fs.rename(tmpOut, outPath);
            Logger.info(`[DopagakiVideo] Exported MP4 guild=${record.guildId} record=${record.recordId} scenes=${scenes.length} hasAudio=${hasAudio}`);
            return outPath;
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
    })().finally(() => {
        if (inFlightExports.get(key) === job) inFlightExports.delete(key);
    });

    inFlightExports.set(key, job);
    return await job;
}
