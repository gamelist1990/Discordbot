import vm from "node:vm";
import { createCanvas } from "canvas";

export const CANVAS_W = 360;
export const CANVAS_H = 640;

const FORBIDDEN_CODE_RE =
    /\b(eval|XMLHttpRequest|WebSocket|EventSource|importScripts|require|process|child_process|__proto__|prototype|localStorage|sessionStorage|indexedDB|postMessage|globalThis|setTimeout|setInterval|debugger)\b|\bnew\s+Function\b|\bfetch\s*\(|\b(window|document|parent|top|location|navigator)\s*\./;

export function validateCanvasCode(rawCode: string): { ok: boolean; code: string; error?: string } {
    if (typeof rawCode !== "string" || !rawCode.trim()) {
        return { ok: false, code: "", error: "canvasCodeが空です" };
    }
    const code = rawCode.trim();
    if (code.length > 36000) {
        return { ok: false, code: "", error: "canvasCodeが長すぎます（14000文字以内にしてください）" };
    }
    const m = code.match(FORBIDDEN_CODE_RE);
    if (m) {
        return { ok: false, code: "", error: `禁止識別子「${m[0]}」は使用できません（純粋なCanvas2D描画コードのみ書いてください）` };
    }
    if (/while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\)/.test(code)) {
        return { ok: false, code: "", error: "無限ループは禁止です" };
    }
    return { ok: true, code };
}

/** Shared low-level Canvas2D helper source injected identically in server node-canvas AND client sandboxed iframe */
export const CANVAS_FX_HELPER_JS = `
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

export interface RenderCheckResult {
    ok: boolean;
    pngBuffer?: Buffer;
    visualStdDev: number;
    edgeRatio: number;
    error?: string;
}

/** Execute AI-authored Canvas2D code safely in isolated node:vm sandbox and return PNG + pixel density metrics */
export function renderCanvasCodeToPng(
    rawCode: string,
    params: {
        t?: number;
        p?: number;
        beat?: number;
        cue?: string;
        width?: number;
        height?: number;
        drawSafeZoneGuide?: boolean;
    } = {},
): RenderCheckResult {
    const check = validateCanvasCode(rawCode);
    if (!check.ok) {
        return { ok: false, visualStdDev: 0, edgeRatio: 0, error: check.error };
    }

    const W = params.width ?? CANVAS_W;
    const H = params.height ?? CANVAS_H;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");

    // Provide roundRect polyfill directly on ctx as well in case AI calls ctx.roundRect(...)
    if (typeof (ctx as any).roundRect !== "function") {
        (ctx as any).roundRect = function (x: number, y: number, w: number, h: number, radii?: number | number[]) {
            const r = Array.isArray(radii) ? radii[0] ?? 0 : Number(radii) || 0;
            const rad = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
            this.moveTo(x + rad, y);
            this.lineTo(x + w - rad, y);
            this.quadraticCurveTo(x + w, y, x + w, y + rad);
            this.lineTo(x + w, y + h - rad);
            this.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
            this.lineTo(x + rad, y + h);
            this.quadraticCurveTo(x, y + h, x, y + h - rad);
            this.lineTo(x, y + rad);
            this.quadraticCurveTo(x, y, x + rad, y);
            this.closePath();
        };
    }

    const scaleX = W / CANVAS_W;
    const scaleY = H / CANVAS_H;
    ctx.save();
    ctx.scale(scaleX, scaleY);

    const wrapped = `
${CANVAS_FX_HELPER_JS}
(function(ctx, W, H, t, p, beat, cue, fx) {
  "use strict";
  ${check.code}
  if (typeof render === "function") {
    render(ctx, W, H, t, p, beat, cue, fx);
  }
})(ctx, W, H, t, p, beat, cue, fx);
`;

    try {
        const sandbox = Object.create(null);
        sandbox.ctx = ctx;
        sandbox.W = CANVAS_W;
        sandbox.H = CANVAS_H;
        sandbox.t = params.t ?? 1.4;
        sandbox.p = params.p ?? 0.65;
        sandbox.beat = params.beat ?? 0.4;
        sandbox.cue = params.cue ?? "";
        sandbox.Math = Math;
        sandbox.Number = Number;
        sandbox.String = String;
        sandbox.Array = Array;
        sandbox.Object = Object;
        sandbox.Boolean = Boolean;
        sandbox.parseInt = parseInt;
        sandbox.parseFloat = parseFloat;
        sandbox.isFinite = isFinite;
        sandbox.isNaN = isNaN;

        vm.runInNewContext(wrapped, sandbox, { timeout: 260 });
    } catch (err: any) {
        return {
            ok: false,
            visualStdDev: 0,
            edgeRatio: 0,
            error: `Canvas実行エラー: ${err?.message || String(err)}`,
        };
    }

    ctx.restore();

    // Measure actual rendered pixel richness (luminance stdDev + edge pixel ratio) BEFORE drawing review guide
    const img = ctx.getImageData(0, 0, W, H).data;
    let sum = 0;
    let sumSq = 0;
    let edges = 0;
    let samples = 0;
    for (let y = 2; y < H - 2; y += 3) {
        for (let x = 2; x < W - 2; x += 3) {
            const idx = (y * W + x) * 4;
            const lum = 0.299 * img[idx] + 0.587 * img[idx + 1] + 0.114 * img[idx + 2];
            sum += lum;
            sumSq += lum * lum;
            const idxR = (y * W + (x + 2)) * 4;
            const lumR = 0.299 * img[idxR] + 0.587 * img[idxR + 1] + 0.114 * img[idxR + 2];
            const idxD = ((y + 2) * W + x) * 4;
            const lumD = 0.299 * img[idxD] + 0.587 * img[idxD + 1] + 0.114 * img[idxD + 2];
            if (Math.abs(lum - lumR) > 16 || Math.abs(lum - lumD) > 16) edges++;
            samples++;
        }
    }
    const mean = sum / Math.max(1, samples);
    const stdDev = Math.sqrt(Math.max(0, sumSq / Math.max(1, samples) - mean * mean));
    const edgeRatio = edges / Math.max(1, samples);

    if (params.drawSafeZoneGuide) {
        ctx.save();
        ctx.scale(scaleX, scaleY);
        ctx.strokeStyle = "rgba(34, 211, 238, 0.55)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(302, 210, 58, 315);
        ctx.strokeRect(0, 540, 360, 100);
        ctx.restore();
    }

    return {
        ok: true,
        pngBuffer: canvas.toBuffer("image/png"),
        visualStdDev: Number(stdDev.toFixed(1)),
        edgeRatio: Number(edgeRatio.toFixed(3)),
    };
}

export function renderUnifiedProgramToPng(
    rawProgram: string,
    target: "thumb" | number,
    params: {
        t?: number;
        p?: number;
        beat?: number;
        cue?: string;
        width?: number;
        height?: number;
        drawSafeZoneGuide?: boolean;
    } = {},
): RenderCheckResult {
    const check = validateCanvasCode(rawProgram);
    if (!check.ok) {
        return { ok: false, visualStdDev: 0, edgeRatio: 0, error: check.error };
    }
    const callSnippet =
        target === "thumb"
            ? `if (typeof drawThumbnail === "function") { drawThumbnail(ctx, W, H, fx); } else if (typeof drawScene === "function") { drawScene(0, ctx, W, H, 1.2, 0.5, 0.45, "", fx); } else { throw new Error("drawThumbnail or drawScene is not defined"); }`
            : `if (typeof drawScene === "function") { drawScene(${target}, ctx, W, H, t, p, beat, cue, fx); } else { throw new Error("drawScene is not defined"); }`;
    return renderCanvasCodeToPng(`${check.code}\n${callSnippet}`, params);
}
