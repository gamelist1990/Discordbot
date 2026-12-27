import React, { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import {
  SPINE_PALETTES,
  bookVisualFor,
  chunkItems,
  hashString,
  prefersReducedMotion,
  shortDateCode,
  smartSpineTitle,
  type BookOriginRect,
  type LibraryDiary,
  type ShelfUnit,
} from "./types";
import styles from "./LibraryPage.module.css";

export interface LibraryScene3DProps {
  shelves: ShelfUnit[];
  activeShelfIndex: number;
  perTier: number;
  theme: "light" | "dark";
  highlightedDiaryIds: Set<string>;
  hoveredDiaryId: string | null;
  pullingDiaryId: string | null;
  returningDiaryId: string | null;
  readerOpen: boolean;
  onHoverDiary: (diaryId: string | null) => void;
  onSelectDiary: (diary: LibraryDiary, originRect: BookOriginRect) => void;
  onSelectShelf: (shelfIndex: number) => void;
  onSwipeShelf: (dir: "next" | "prev") => void;
  onSlotRectLookupReady?: (
    lookup: (diaryId: string) => BookOriginRect | null,
  ) => void;
}

type BookRecord3D = {
  diary: LibraryDiary;
  shelfIndex: number;
  group: THREE.Group;
  hitMesh: THREE.Mesh;
  spineMat: THREE.MeshStandardMaterial;
  frontCoverMat: THREE.MeshStandardMaterial;
  frontCoverReady: boolean;
  shadowMeshes: THREE.Mesh[];
  restWorldPos: THREE.Vector3;
  restRotZ: number;
  width: number;
  height: number;
  depth: number;
  hoverAmt: number;
  pullAmt: number;
};

// Duke Humfrey / Bodleian refined architectural proportions
const BAY_WIDTH = 2.74;
const BAY_STEP_X = 3.28;
const BAY_BASE_Y = 0.46;
const BAY_HEIGHT = 2.52;
const TIER_Y = [1.74, 0.84];
const CROWN_Y = BAY_BASE_Y + BAY_HEIGHT + 0.18; // 3.16
const GALLERY_Y = 3.74;
const CEILING_Y = 6.95;

const SERIF_FONT =
  '"Shippori Mincho", "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", Georgia, serif';
const SPINE_READABLE_FONT =
  '"Hiragino Kaku Gothic ProN", "Yu Gothic", "Noto Sans JP", "Shippori Mincho", sans-serif';

function easeInOutCubic(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function easeOutCubic(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - x, 3);
}

function bayCenterX(index: number): number {
  return index * BAY_STEP_X;
}

function cameraPoseForShelf(
  index: number,
  aspect: number,
  fovDeg: number,
): { pos: THREE.Vector3; lookAt: THREE.Vector3 } {
  const x = bayCenterX(index);
  const tanHalfV = Math.tan(THREE.MathUtils.degToRad(fovDeg * 0.5));
  const safeAspect = Math.max(0.45, aspect);

  // Dead-center straight front-on framing — closer on mobile so book spines are big & effortless to read!
  const desiredW = safeAspect < 0.85 ? 2.94 : safeAspect < 1.15 ? 3.35 : 4.1;
  const desiredH = safeAspect < 0.85 ? 3.58 : 4.08;

  const zForW = (desiredW * 0.5) / (tanHalfV * safeAspect);
  const zForH = (desiredH * 0.5) / tanHalfV;
  const camZ = Math.max(zForW, zForH, 4.45);

  const lookY = safeAspect < 0.85 ? 1.6 : 1.66;
  const camY = safeAspect < 0.85 ? 1.7 : 1.8;

  return {
    pos: new THREE.Vector3(x, camY, camZ),
    lookAt: new THREE.Vector3(x, lookY, 0),
  };
}

// ---------- Sobel Tangent-Space Normal Map Generator ----------

function heightCanvasToNormalTexture(
  heightCanvas: HTMLCanvasElement,
  strength = 2.6,
  repeat = true,
): THREE.CanvasTexture {
  const w = heightCanvas.width;
  const h = heightCanvas.height;
  const srcCtx = heightCanvas.getContext("2d")!;
  const src = srcCtx.getImageData(0, 0, w, h).data;

  const outCanvas = document.createElement("canvas");
  outCanvas.width = w;
  outCanvas.height = h;
  const outCtx = outCanvas.getContext("2d")!;
  const outImg = outCtx.createImageData(w, h);
  const dst = outImg.data;

  const sample = (x: number, y: number): number => {
    const cx = ((x % w) + w) % w;
    const cy = ((y % h) + h) % h;
    return src[(cy * w + cx) * 4] / 255;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const tl = sample(x - 1, y - 1);
      const t = sample(x, y - 1);
      const tr = sample(x + 1, y - 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b = sample(x, y + 1);
      const br = sample(x + 1, y + 1);

      const dX = tr + 2 * r + br - (tl + 2 * l + bl);
      const dY = bl + 2 * b + br - (tl + 2 * t + tr);

      let nx = -dX * strength;
      let ny = -dY * strength;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const idx = (y * w + x) * 4;
      dst[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      dst[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      dst[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      dst[idx + 3] = 255;
    }
  }
  outCtx.putImageData(outImg, 0, 0);

  const tex = new THREE.CanvasTexture(outCanvas);
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
  }
  return tex;
}

// ---------- High-Resolution Aged English Oak PBR (Diffuse + True Normal + Roughness) ----------

function createAgedOakPBR(
  baseHex: string,
  deepHex: string,
  highlightHex: string,
  planks = 6,
  resolution = 512,
): {
  map: THREE.CanvasTexture;
  normal: THREE.CanvasTexture;
  roughness: THREE.CanvasTexture;
} {
  const dCanvas = document.createElement("canvas");
  dCanvas.width = resolution;
  dCanvas.height = resolution;
  const dCtx = dCanvas.getContext("2d")!;

  const hCanvas = document.createElement("canvas");
  hCanvas.width = resolution;
  hCanvas.height = resolution;
  const hCtx = hCanvas.getContext("2d")!;

  const rCanvas = document.createElement("canvas");
  rCanvas.width = resolution;
  rCanvas.height = resolution;
  const rCtx = rCanvas.getContext("2d")!;

  dCtx.fillStyle = baseHex;
  dCtx.fillRect(0, 0, resolution, resolution);
  hCtx.fillStyle = "#888888";
  hCtx.fillRect(0, 0, resolution, resolution);
  rCtx.fillStyle = "#9a9a9a";
  rCtx.fillRect(0, 0, resolution, resolution);

  const plankH = resolution / planks;
  for (let p = 0; p < planks; p++) {
    const py = p * plankH;
    const h = hashString(`oakplank:${baseHex}:${p}`);
    dCtx.fillStyle =
      p % 2 === 0 ? "rgba(0,0,0,0.08)" : "rgba(255,242,220,0.04)";
    dCtx.fillRect(0, py, resolution, plankH);

    rCtx.fillStyle = p % 2 === 0 ? "#8e8e8e" : "#a8a8a8";
    rCtx.fillRect(0, py, resolution, plankH);

    const strands = Math.round(plankH * 1.8);
    for (let s = 0; s < strands; s++) {
      const sy = py + (s / strands) * plankH;
      const freq = 0.014 + ((h + s) % 9) * 0.0035;
      const amp = 1.5 + ((h + s * 3) % 6) * 0.85;
      const isHighlight = s % 5 === 0;
      const isDeepPore = s % 6 === 0;

      dCtx.strokeStyle = isHighlight ? highlightHex : deepHex;
      dCtx.globalAlpha = isHighlight ? 0.11 : isDeepPore ? 0.3 : 0.15;
      dCtx.lineWidth = isDeepPore ? 1.5 : 0.9;
      dCtx.beginPath();
      dCtx.moveTo(0, sy);
      for (let x = 0; x <= resolution; x += 24) {
        const yOff =
          Math.sin(x * freq + p * 2.1 + s * 0.3) * amp +
          Math.cos(x * freq * 0.45 + s) * (amp * 0.45);
        dCtx.lineTo(x, sy + yOff);
      }
      dCtx.stroke();

      if (isDeepPore || isHighlight) {
        hCtx.strokeStyle = isDeepPore ? "#3e3e3e" : "#b0b0b0";
        hCtx.globalAlpha = isDeepPore ? 0.48 : 0.28;
        hCtx.lineWidth = isDeepPore ? 1.4 : 1.0;
        hCtx.beginPath();
        hCtx.moveTo(0, sy);
        for (let x = 0; x <= resolution; x += 32) {
          const yOff = Math.sin(x * freq + p * 2.1 + s * 0.3) * amp;
          hCtx.lineTo(x, sy + yOff);
        }
        hCtx.stroke();

        rCtx.strokeStyle = isDeepPore ? "#dcdcdc" : "#727272";
        rCtx.globalAlpha = 0.32;
        rCtx.lineWidth = 1.3;
        rCtx.beginPath();
        rCtx.moveTo(0, sy);
        rCtx.lineTo(resolution, sy);
        rCtx.stroke();
      }
    }

    // Subtle fine quarter-sawn oak medullary flecks
    for (let f = 0; f < 18; f++) {
      const fx = ((h * 13 + f * 79) % (resolution - 40)) + 10;
      const fy = py + ((h + f * 37) % Math.max(8, Math.floor(plankH - 6))) + 3;
      dCtx.globalAlpha = 0.08;
      dCtx.fillStyle = highlightHex;
      dCtx.fillRect(fx, fy, 12 + (f % 14), 1.6);
      hCtx.globalAlpha = 0.22;
      hCtx.fillStyle = "#b8b8b8";
      hCtx.fillRect(fx, fy, 12 + (f % 14), 1.6);
    }

    // Cathedral grain knot on occasional planks
    if (h % 3 === 0) {
      const kx = (h % (resolution - 120)) + 60;
      const ky = py + plankH * (0.35 + ((h >>> 4) % 30) / 100);
      dCtx.globalAlpha = 0.2;
      dCtx.strokeStyle = deepHex;
      for (let ring = 1; ring <= 4; ring++) {
        dCtx.beginPath();
        dCtx.ellipse(kx, ky, ring * 18, ring * 4.5, 0.05, 0, Math.PI * 2);
        dCtx.stroke();
      }
    }

    // Recessed plank seam with crisp bevel
    if (p > 0) {
      dCtx.globalAlpha = 0.56;
      dCtx.fillStyle = "#0a0503";
      dCtx.fillRect(0, py - 1.5, resolution, 3);
      dCtx.globalAlpha = 0.14;
      dCtx.fillStyle = highlightHex;
      dCtx.fillRect(0, py + 1.5, resolution, 1.5);

      hCtx.globalAlpha = 0.95;
      hCtx.fillStyle = "#101010";
      hCtx.fillRect(0, py - 1.5, resolution, 3.5);
    }
  }

  dCtx.globalAlpha = 1;
  hCtx.globalAlpha = 1;
  rCtx.globalAlpha = 1;

  const map = new THREE.CanvasTexture(dCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;

  const normal = heightCanvasToNormalTexture(hCanvas, 2.2, true);

  const roughness = new THREE.CanvasTexture(rCanvas);
  roughness.wrapS = THREE.RepeatWrapping;
  roughness.wrapT = THREE.RepeatWrapping;

  return { map, normal, roughness };
}

/**
 * Shared Tactile Bookbinding PBR Normal & Roughness Maps (Leather / Linen / Cloth).
 * Shared across all books so GPU VRAM stays light while every book catches realistic micro-specular grain!
 */
function createSharedBindingPBR(
  kind: "leather" | "linen" | "cloth",
): { normal: THREE.CanvasTexture; roughness: THREE.CanvasTexture } {
  const size = 256;
  const hCanvas = document.createElement("canvas");
  hCanvas.width = size;
  hCanvas.height = size;
  const hCtx = hCanvas.getContext("2d")!;

  const rCanvas = document.createElement("canvas");
  rCanvas.width = size;
  rCanvas.height = size;
  const rCtx = rCanvas.getContext("2d")!;

  hCtx.fillStyle = "#808080";
  hCtx.fillRect(0, 0, size, size);
  rCtx.fillStyle = kind === "leather" ? "#989898" : "#c6c6c6";
  rCtx.fillRect(0, 0, size, size);

  if (kind === "leather") {
    // Organic pebbled morocco leather cells
    const step = 6;
    for (let y = 0; y < size; y += step) {
      for (let x = 0; x < size; x += step) {
        const jx = ((x * 29 + y * 13) % 5) - 2;
        const jy = ((x * 17 + y * 31) % 5) - 2;
        const cx = x + jx;
        const cy = y + jy;
        const rad = 2.4 + ((x + y) % 3) * 0.45;
        const g = hCtx.createRadialGradient(cx, cy, 0.3, cx, cy, rad);
        g.addColorStop(0, "#cccccc");
        g.addColorStop(0.7, "#969696");
        g.addColorStop(1, "#383838");
        hCtx.fillStyle = g;
        hCtx.beginPath();
        hCtx.arc(cx, cy, rad, 0, Math.PI * 2);
        hCtx.fill();

        rCtx.fillStyle = (x + y) % 12 === 0 ? "#7c7c7c" : "#aa9e98";
        rCtx.fillRect(x, y, step - 1, step - 1);
      }
    }
  } else if (kind === "linen") {
    // Crisp archival woven linen warp & weft
    for (let y = 0; y < size; y += 4) {
      for (let x = 0; x < size; x += 4) {
        const over = ((x >> 2) + (y >> 2)) % 2 === 0;
        hCtx.fillStyle = over ? "#b4b4b4" : "#565656";
        hCtx.fillRect(x, y, 3, 2);
        hCtx.fillStyle = over ? "#5a5a5a" : "#adadad";
        hCtx.fillRect(x, y + 2, 2, 2);
        rCtx.fillStyle = over ? "#c2c2c2" : "#dadada";
        rCtx.fillRect(x, y, 4, 4);
      }
    }
  } else {
    // Fine ribbed archival buckram cloth
    for (let y = 0; y < size; y += 3) {
      hCtx.fillStyle = y % 6 === 0 ? "#a8a8a8" : "#606060";
      hCtx.fillRect(0, y, size, 1.5);
    }
    for (let x = 0; x < size; x += 5) {
      hCtx.fillStyle = "rgba(0,0,0,0.18)";
      hCtx.fillRect(x, 0, 1.2, size);
    }
  }

  const normal = heightCanvasToNormalTexture(
    hCanvas,
    kind === "leather" ? 2.8 : 2.1,
    true,
  );
  normal.repeat.set(1.4, 3.2);

  const roughness = new THREE.CanvasTexture(rCanvas);
  roughness.wrapS = THREE.RepeatWrapping;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.repeat.set(1.4, 3.2);

  return { normal, roughness };
}

/**
 * Recessed Wainscot Oak Backboard Texture WITH Deep Baked Architectural AO
 * & Warm Downward Lamp Glow Pools
 */
function createWainscotBackTexture(isDark: boolean): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = isDark ? "#17100b" : "#2c1e14";
  ctx.fillRect(0, 0, 512, 512);

  for (let x = 0; x < 512; x += 2) {
    ctx.fillStyle =
      x % 6 === 0
        ? "rgba(0, 0, 0, 0.2)"
        : "rgba(255, 236, 210, 0.025)";
    ctx.fillRect(x, 0, 1.5, 512);
  }

  const cols = 3;
  const rows = 2;
  const cw = 512 / cols;
  const ch = 512 / rows;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const px = c * cw + 14;
      const py = r * ch + 14;
      const pw = cw - 28;
      const ph = ch - 28;

      ctx.strokeStyle = "rgba(0, 0, 0, 0.62)";
      ctx.lineWidth = 5;
      ctx.strokeRect(px, py, pw, ph);

      ctx.strokeStyle = isDark
        ? "rgba(210, 178, 134, 0.08)"
        : "rgba(235, 206, 168, 0.14)";
      ctx.lineWidth = 1.8;
      ctx.strokeRect(px + 6, py + 6, pw - 12, ph - 12);

      const pg = ctx.createLinearGradient(px, py, px, py + ph);
      pg.addColorStop(0, "rgba(0, 0, 0, 0.24)");
      pg.addColorStop(0.5, "rgba(255, 240, 216, 0.03)");
      pg.addColorStop(1, "rgba(0, 0, 0, 0.28)");
      ctx.fillStyle = pg;
      ctx.fillRect(px + 8, py + 8, pw - 16, ph - 16);
    }
  }

  // Soft warm downward wash from the twin brass gallery lamps
  for (const lx of [136, 376]) {
    const g = ctx.createRadialGradient(lx, 36, 8, lx, 150, 200);
    g.addColorStop(
      0,
      isDark ? "rgba(255, 204, 128, 0.26)" : "rgba(255, 236, 198, 0.18)",
    );
    g.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 512, 340);
  }

  // Deep Baked Perimeter & Mid-Shelf Ambient Occlusion
  const topAO = ctx.createLinearGradient(0, 0, 0, 96);
  topAO.addColorStop(0, "rgba(4, 2, 1, 0.8)");
  topAO.addColorStop(1, "rgba(4, 2, 1, 0)");
  ctx.fillStyle = topAO;
  ctx.fillRect(0, 0, 512, 96);

  const midShelfAO = ctx.createLinearGradient(0, 242, 0, 336);
  midShelfAO.addColorStop(0, "rgba(4, 2, 1, 0.82)");
  midShelfAO.addColorStop(1, "rgba(4, 2, 1, 0)");
  ctx.fillStyle = midShelfAO;
  ctx.fillRect(0, 242, 512, 94);

  const leftAO = ctx.createLinearGradient(0, 0, 60, 0);
  leftAO.addColorStop(0, "rgba(4, 2, 1, 0.72)");
  leftAO.addColorStop(1, "rgba(4, 2, 1, 0)");
  ctx.fillStyle = leftAO;
  ctx.fillRect(0, 0, 60, 512);

  const rightAO = ctx.createLinearGradient(512, 0, 452, 0);
  rightAO.addColorStop(0, "rgba(4, 2, 1, 0.72)");
  rightAO.addColorStop(1, "rgba(4, 2, 1, 0)");
  ctx.fillStyle = rightAO;
  ctx.fillRect(452, 0, 60, 512);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPaperEdgeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#eae0ca";
  ctx.fillRect(0, 0, 128, 256);

  for (let x = 0; x < 128; x += 2) {
    ctx.fillStyle =
      x % 4 === 0
        ? "rgba(120, 102, 74, 0.36)"
        : "rgba(255, 250, 238, 0.34)";
    ctx.fillRect(x, 0, 1, 256);
  }
  const grad = ctx.createLinearGradient(0, 0, 128, 0);
  grad.addColorStop(0, "rgba(42, 30, 16, 0.42)");
  grad.addColorStop(0.18, "rgba(0, 0, 0, 0)");
  grad.addColorStop(0.82, "rgba(0, 0, 0, 0)");
  grad.addColorStop(1, "rgba(42, 30, 16, 0.38)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 256);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createCofferedCeilingTexture(isDark: boolean): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = isDark ? "#1a120c" : "#3a281b";
  ctx.fillRect(0, 0, 512, 512);

  const panelTones = isDark
    ? ["#24221f", "#2e1f1c", "#1e2727", "#2d261c"]
    : ["#57544c", "#6a443a", "#455554", "#6b5840"];

  const pad = 26;
  const half = 256;
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 2; c++) {
      const x = c * half + pad;
      const y = r * half + pad;
      const w = half - pad * 2;
      const h = half - pad * 2;

      ctx.fillStyle = isDark ? "#120c08" : "#271b12";
      ctx.fillRect(x - 10, y - 10, w + 20, h + 20);

      ctx.fillStyle = panelTones[(r * 2 + c) % panelTones.length];
      ctx.fillRect(x, y, w, h);

      ctx.strokeStyle = isDark
        ? "rgba(214, 190, 144, 0.22)"
        : "rgba(242, 226, 194, 0.38)";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(x + 12, y + 12, w - 24, h - 24);

      const cx = x + w / 2;
      const cy = y + h / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, 34, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = isDark
        ? "rgba(210, 184, 134, 0.15)"
        : "rgba(245, 230, 198, 0.25)";
      ctx.beginPath();
      ctx.arc(cx, cy, 15, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGothicWindowTexture(isDark: boolean): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 384;
  canvas.height = 512;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = isDark ? "#191410" : "#d6cec0";
  ctx.fillRect(0, 0, 384, 512);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(32, 492);
  ctx.lineTo(32, 168);
  ctx.quadraticCurveTo(32, 34, 192, 18);
  ctx.quadraticCurveTo(352, 34, 352, 168);
  ctx.lineTo(352, 492);
  ctx.closePath();
  ctx.clip();

  const grad = ctx.createLinearGradient(0, 18, 0, 492);
  if (isDark) {
    grad.addColorStop(0, "#172033");
    grad.addColorStop(0.55, "#212e47");
    grad.addColorStop(1, "#2d374c");
  } else {
    grad.addColorStop(0, "#fffdf9");
    grad.addColorStop(0.5, "#faf3e3");
    grad.addColorStop(1, "#eddcc0");
  }
  ctx.fillStyle = grad;
  ctx.fillRect(32, 18, 320, 474);

  ctx.strokeStyle = isDark
    ? "rgba(16, 20, 30, 0.5)"
    : "rgba(118, 106, 88, 0.26)";
  ctx.lineWidth = 1.5;
  for (let i = -480; i < 860; i += 20) {
    ctx.beginPath();
    ctx.moveTo(i, 18);
    ctx.lineTo(i + 320, 492);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i + 320, 18);
    ctx.lineTo(i, 492);
    ctx.stroke();
  }

  ctx.fillStyle = isDark ? "#17130f" : "#4b4136";
  for (const mx of [112, 192, 272]) {
    ctx.fillRect(mx - 5, 18, 10, 474);
  }
  ctx.fillRect(32, 232, 320, 14);
  ctx.fillRect(32, 136, 320, 8);

  ctx.strokeStyle = isDark ? "#17130f" : "#4b4136";
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(192, 82, 26, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = isDark ? "#18120d" : "#423224";
  ctx.lineWidth = 14;
  ctx.beginPath();
  ctx.moveTo(32, 492);
  ctx.lineTo(32, 168);
  ctx.quadraticCurveTo(32, 34, 192, 18);
  ctx.quadraticCurveTo(352, 34, 352, 168);
  ctx.lineTo(352, 492);
  ctx.closePath();
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function cleanChannelDisplay(channelName: string): string {
  let s = channelName || "";
  try {
    s = s.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "");
  } catch {
    // ignore
  }
  s = s.replace(/^[\s|｜・\-]+/, "").trim();
  return s || channelName;
}

/**
 * High-DPI 1024x192 Smoked Cast-Bronze Engraved Plaque Face
 * Framed inside a REAL 3D mitered brass bezel with 3D corner rivets (NOT a flat drawn box!).
 */
function createEngravedBronzePlaqueTexture(
  channelName: string,
  shelfIndexInChannel: number,
  totalShelvesInChannel: number,
  isDark: boolean,
): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 192;
  const ctx = canvas.getContext("2d")!;

  // Smoked oxidized bronze base with subtle radial patina & brushed hairline
  const grad = ctx.createLinearGradient(0, 0, 1024, 192);
  if (isDark) {
    grad.addColorStop(0, "#1c1611");
    grad.addColorStop(0.5, "#282018");
    grad.addColorStop(1, "#16110d");
  } else {
    grad.addColorStop(0, "#2b2118");
    grad.addColorStop(0.5, "#382c20");
    grad.addColorStop(1, "#221a12");
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1024, 192);

  // Fine horizontal brushed bronze metal grain
  for (let y = 0; y < 192; y += 2) {
    ctx.fillStyle =
      y % 4 === 0 ? "rgba(255, 240, 200, 0.024)" : "rgba(0, 0, 0, 0.08)";
    ctx.fillRect(0, y, 1024, 1);
  }

  // Deep recessed perimeter shadow (cast from the physical 3D brass frame rails!)
  const insetTop = ctx.createLinearGradient(0, 0, 0, 26);
  insetTop.addColorStop(0, "rgba(0, 0, 0, 0.65)");
  insetTop.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = insetTop;
  ctx.fillRect(0, 0, 1024, 26);

  const insetBot = ctx.createLinearGradient(0, 192, 0, 170);
  insetBot.addColorStop(0, "rgba(0, 0, 0, 0.5)");
  insetBot.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = insetBot;
  ctx.fillRect(0, 170, 1024, 22);

  // Subtle single engraved hairline rule
  ctx.strokeStyle = "rgba(218, 190, 134, 0.36)";
  ctx.lineWidth = 2;
  ctx.strokeRect(22, 18, 980, 156);

  // Crisp luminous engraved gold-ivory Mincho lettering
  const cleanName = cleanChannelDisplay(channelName);
  const label = `# ${cleanName}`;
  const trimmed = label.length > 20 ? `${label.slice(0, 19)}…` : label;
  const yCenter = totalShelvesInChannel > 1 ? 74 : 98;

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 54px ${SERIF_FONT}`;
  // Engraved recess shadow above + bright gold highlight
  ctx.fillStyle = "rgba(0, 0, 0, 0.68)";
  ctx.fillText(trimmed, 512, yCenter - 2);
  ctx.fillStyle = "#f8ecd4";
  ctx.fillText(trimmed, 512, yCenter);

  if (totalShelvesInChannel > 1) {
    ctx.font = `600 30px ${SERIF_FONT}`;
    ctx.fillStyle = "#d9bf8c";
    ctx.fillText(
      `第 ${shelfIndexInChannel + 1} 棚 ／ 全 ${totalShelvesInChannel} 棚`,
      512,
      138,
    );
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Ultra-Crisp 512x1024 Rare-Book Spine Diffuse Texture
 * 3 distinct authentic bookbinding styles with high-contrast recessed title labels (題箋 / morocco patch)
 * so every character is razor-sharp & effortlessly legible even on iPhone screens!
 */
function createCrispBookSpineTexture(
  diary: LibraryDiary,
  anisotropy: number,
): THREE.CanvasTexture {
  const visual = bookVisualFor(diary);
  const styleVariant = hashString(`style:${diary.id}`) % 3; // 0: dark morocco patch, 1: ivory 題箋 paper label, 2: gilt blind-tooled full leather
  const w = 512;
  const h = 1024;

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;

  // Rich curved leather/cloth base shading (deep hinges + subtle center dome + worn head/tail)
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, "#100a07");
  grad.addColorStop(0.08, visual.palette.dark);
  grad.addColorStop(0.28, visual.palette.light);
  grad.addColorStop(0.54, visual.palette.base);
  grad.addColorStop(0.86, visual.palette.dark);
  grad.addColorStop(1, "#0d0805");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Subtle head/tail patina & top-down light falloff
  const vPatina = ctx.createLinearGradient(0, 0, 0, h);
  vPatina.addColorStop(0, "rgba(0, 0, 0, 0.36)");
  vPatina.addColorStop(0.07, "rgba(255, 245, 224, 0.06)");
  vPatina.addColorStop(0.5, "rgba(0, 0, 0, 0)");
  vPatina.addColorStop(0.93, "rgba(0, 0, 0, 0.08)");
  vPatina.addColorStop(1, "rgba(0, 0, 0, 0.42)");
  ctx.fillStyle = vPatina;
  ctx.fillRect(0, 0, w, h);

  // Subtle blind-tooled vertical French-joint hinge lines along left & right edges
  ctx.fillStyle = "rgba(0, 0, 0, 0.42)";
  ctx.fillRect(26, 0, 5, h);
  ctx.fillRect(w - 31, 0, 5, h);
  ctx.fillStyle = "rgba(255, 244, 220, 0.09)";
  ctx.fillRect(32, 0, 3, h);
  ctx.fillRect(w - 35, 0, 3, h);

  // Fine blind-tooled & gilt fillets flanking each physical curved 3D leather cord
  const drawGiltBand = (y: number, thickness: number) => {
    ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
    ctx.fillRect(28, y + thickness, w - 56, 6);
    ctx.fillStyle = visual.palette.foil;
    ctx.globalAlpha = 0.78;
    ctx.fillRect(34, y, w - 68, thickness);
    ctx.globalAlpha = 1;
  };
  drawGiltBand(66, 5);
  drawGiltBand(196, 4.5);
  drawGiltBand(858, 4.5);
  drawGiltBand(942, 5);

  // Top Date Compartment (12.27) — crisp, bold, effortlessly legible even on mobile
  const dateCode = shortDateCode(diary.date);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 62px ${SPINE_READABLE_FONT}`;
  ctx.fillStyle = "rgba(0, 0, 0, 0.68)";
  ctx.fillText(dateCode, w / 2, 134);
  ctx.fillStyle = "#fff1cc";
  ctx.fillText(dateCode, w / 2, 131);

  // Lower Compartment subtle fleuron diamond
  ctx.fillStyle = visual.palette.foil;
  ctx.globalAlpha = 0.62;
  ctx.beginPath();
  ctx.moveTo(w / 2, 882);
  ctx.lineTo(w / 2 + 18, 902);
  ctx.lineTo(w / 2, 922);
  ctx.lineTo(w / 2 - 18, 902);
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 1;

  // Center Title Panel (wider, high-contrast authentic rare-book titling piece for effortless mobile readability!)
  const px = 48;
  const py = 216;
  const pw = w - 96;
  const ph = 626;

  let inkColor = "#fffaf0";
  let inkShadow = "rgba(0, 0, 0, 0.84)";

  if (styleVariant === 0) {
    // Style 0: Recessed Deep Ebony-Morocco Leather Title Patch + Double Gold Fillet
    ctx.fillStyle = "rgba(0, 0, 0, 0.52)";
    ctx.fillRect(px - 4, py - 4, pw + 8, ph + 8);

    const patchGrad = ctx.createLinearGradient(px, py, px + pw, py);
    patchGrad.addColorStop(0, "#100c0a");
    patchGrad.addColorStop(0.32, "#1c1510");
    patchGrad.addColorStop(0.68, "#16110d");
    patchGrad.addColorStop(1, "#0d0907");
    ctx.fillStyle = patchGrad;
    ctx.fillRect(px, py, pw, ph);

    ctx.strokeStyle = visual.palette.foil;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 4;
    ctx.strokeRect(px + 6, py + 6, pw - 12, ph - 12);
    ctx.globalAlpha = 0.42;
    ctx.lineWidth = 2;
    ctx.strokeRect(px + 16, py + 16, pw - 32, ph - 32);
    ctx.globalAlpha = 1;

    inkColor = "#fffaf0";
    inkShadow = "rgba(0, 0, 0, 0.9)";
  } else if (styleVariant === 1) {
    // Style 1: Warm Toned Archival Parchment Title Label (題箋) + Ultra-Crisp Bold Ink (zero fade!)
    ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
    ctx.fillRect(px + 4, py + 6, pw, ph);

    const paperGrad = ctx.createLinearGradient(px, py, px + pw, py);
    paperGrad.addColorStop(0, "#bca680");
    paperGrad.addColorStop(0.18, "#d7c6a2");
    paperGrad.addColorStop(0.75, "#cfb992");
    paperGrad.addColorStop(1, "#b19b75");
    ctx.fillStyle = paperGrad;
    ctx.fillRect(px, py, pw, ph);

    ctx.fillStyle = "rgba(74, 52, 28, 0.05)";
    for (let fy = py + 8; fy < py + ph - 8; fy += 14) {
      ctx.fillRect(px + 10, fy, pw - 20, 2);
    }

    ctx.strokeStyle = "#322112";
    ctx.globalAlpha = 0.88;
    ctx.lineWidth = 4.5;
    ctx.strokeRect(px + 12, py + 12, pw - 24, ph - 24);
    ctx.globalAlpha = 0.46;
    ctx.lineWidth = 2;
    ctx.strokeRect(px + 20, py + 20, pw - 40, ph - 40);
    ctx.globalAlpha = 1;

    inkColor = "#0d0804";
    inkShadow = "rgba(255, 248, 232, 0.25)";
  } else {
    // Style 2: Deepened Leather Cartouche + Luminous Ivory-Gold Embossing
    ctx.fillStyle = "rgba(10, 7, 5, 0.52)";
    ctx.fillRect(px, py, pw, ph);

    ctx.strokeStyle = visual.palette.foil;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = 4;
    ctx.strokeRect(px, py, pw, ph);
    ctx.globalAlpha = 0.36;
    ctx.lineWidth = 2;
    ctx.strokeRect(px + 12, py + 12, pw - 24, ph - 24);
    ctx.globalAlpha = 1;

    inkColor = "#fffaf0";
    inkShadow = "rgba(0, 0, 0, 0.92)";
  }

  // Ultra-Crisp High-Legibility Vertical Title (8 chars max -> BIG bold glyphs readable at a glance on iPhone!)
  const title = smartSpineTitle(diary, 8);
  const chars = Array.from(title);
  const innerTop = py + 28;
  const innerH = ph - 56;
  const step = Math.min(76, innerH / Math.max(1, chars.length));
  const fontSize = Math.max(54, Math.min(72, Math.floor(step * 0.86)));

  ctx.font = `700 ${fontSize}px ${SPINE_READABLE_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const totalTextH = chars.length * step;
  let curY = innerTop + (innerH - totalTextH) * 0.5 + step * 0.5;

  for (const ch of chars) {
    if (curY > innerTop + innerH) break;
    const rotate =
      ch === "ー" ||
      ch === "-" ||
      ch === "〜" ||
      ch === "…" ||
      ch === "（" ||
      ch === "）" ||
      ch === "「" ||
      ch === "」" ||
      ch === "『" ||
      ch === "』";

    const drawChar = (fill: string, ox: number, oy: number, strokeW = 0) => {
      ctx.fillStyle = fill;
      if (rotate) {
        ctx.save();
        ctx.translate(w / 2 + ox, curY + oy);
        ctx.rotate(Math.PI / 2);
        if (strokeW > 0) {
          ctx.strokeStyle = fill;
          ctx.lineWidth = strokeW;
          ctx.strokeText(ch, 0, 0);
        }
        ctx.fillText(ch, 0, 0);
        ctx.restore();
      } else {
        if (strokeW > 0) {
          ctx.strokeStyle = fill;
          ctx.lineWidth = strokeW;
          ctx.strokeText(ch, w / 2 + ox, curY + oy);
        }
        ctx.fillText(ch, w / 2 + ox, curY + oy);
      }
    };

    // High-contrast deboss shadow + bold crisp main glyphs
    drawChar(inkShadow, 0, styleVariant === 1 ? 1.5 : 3.5);
    drawChar(inkColor, 0, 0, styleVariant === 1 ? 2.2 : 0.8);
    curY += step;
  }

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = Math.min(8, anisotropy);
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  return map;
}

/**
 * High-DPI Embossed Front Hardcover Texture (512x768) — Created Lazily On Demand!
 */
function createMuseumFrontCoverTexture(
  diary: LibraryDiary,
  anisotropy: number,
): THREE.CanvasTexture {
  const visual = bookVisualFor(diary);
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 768;
  const ctx = canvas.getContext("2d")!;

  const bg = ctx.createLinearGradient(0, 0, 512, 768);
  bg.addColorStop(0, visual.palette.light);
  bg.addColorStop(0.45, visual.palette.base);
  bg.addColorStop(1, visual.palette.dark);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 768);

  // Subtle perimeter antique vignette
  const vig = ctx.createRadialGradient(270, 384, 100, 270, 384, 460);
  vig.addColorStop(0, "rgba(255, 245, 224, 0.04)");
  vig.addColorStop(1, "rgba(0, 0, 0, 0.32)");
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, 512, 768);

  // Deep leather French hinge groove on left side
  const hinge = ctx.createLinearGradient(0, 0, 56, 0);
  hinge.addColorStop(0, "rgba(0, 0, 0, 0.55)");
  hinge.addColorStop(0.38, "rgba(0, 0, 0, 0.25)");
  hinge.addColorStop(0.52, "rgba(255, 248, 230, 0.14)");
  hinge.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = hinge;
  ctx.fillRect(0, 0, 56, 768);

  // Double gold-tooled border frame + corner squares
  ctx.strokeStyle = visual.palette.foil;
  ctx.globalAlpha = 0.72;
  ctx.lineWidth = 3;
  ctx.strokeRect(58, 44, 410, 680);
  ctx.globalAlpha = 0.36;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(70, 56, 386, 656);
  ctx.globalAlpha = 0.65;
  ctx.lineWidth = 2;
  for (const [cx, cy] of [
    [70, 56],
    [438, 56],
    [70, 694],
    [438, 694],
  ]) {
    ctx.strokeRect(cx, cy, 18, 18);
  }
  ctx.globalAlpha = 1;

  // Channel & date header
  ctx.fillStyle = "#ebd3a2";
  ctx.font = `600 22px ${SERIF_FONT}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const cleanCh = cleanChannelDisplay(diary.channelName);
  const chLabel =
    cleanCh.length > 15 ? `#${cleanCh.slice(0, 14)}…` : `#${cleanCh}`;
  ctx.fillText(chLabel, 94, 96);

  ctx.textAlign = "right";
  ctx.fillText(diary.dateLabel || diary.date, 434, 96);

  ctx.fillStyle = visual.palette.foil;
  ctx.globalAlpha = 0.4;
  ctx.fillRect(94, 134, 340, 1.5);
  ctx.globalAlpha = 1;

  // Embossed Mincho title
  const titleText = smartSpineTitle(diary, 34);
  ctx.font = `700 38px ${SERIF_FONT}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";

  const lines: string[] = [];
  let buf = "";
  for (const ch of Array.from(titleText)) {
    const test = buf + ch;
    if (ctx.measureText(test).width > 332 && buf) {
      lines.push(buf);
      buf = ch;
      if (lines.length >= 3) break;
    } else {
      buf = test;
    }
  }
  if (buf && lines.length < 4) lines.push(buf);

  const lineH = 56;
  const topY = 345 - (lines.length * lineH) / 2;
  lines.forEach((ln, i) => {
    ctx.fillStyle = "rgba(0, 0, 0, 0.56)";
    ctx.fillText(ln, 94, topY + i * lineH + 2.5);
    ctx.fillStyle = "#fff6e3";
    ctx.fillText(ln, 94, topY + i * lineH);
  });

  ctx.fillStyle = visual.palette.foil;
  ctx.globalAlpha = 0.7;
  ctx.fillRect(94, topY + lines.length * lineH + 22, 82, 3);
  ctx.globalAlpha = 1;

  ctx.fillStyle = "#e8cf9d";
  ctx.globalAlpha = 0.88;
  ctx.font = `500 20px ${SERIF_FONT}`;
  ctx.textAlign = "left";
  ctx.fillText(`${diary.charCount.toLocaleString()} 文字`, 94, 646);
  ctx.textAlign = "right";
  ctx.fillText("サーバー日記図書館", 434, 646);
  ctx.globalAlpha = 1;

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, anisotropy);
  return tex;
}

// ---------- Precision Sculpted 3D Architectural & Book Geometries ----------

function createOrnateColumnGeo(height: number): THREE.LatheGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.155, 0),
    new THREE.Vector2(0.155, 0.12),
    new THREE.Vector2(0.132, 0.17),
    new THREE.Vector2(0.145, 0.21),
    new THREE.Vector2(0.112, 0.27),
    new THREE.Vector2(0.122, 0.31),
    new THREE.Vector2(0.098, 0.37),
    new THREE.Vector2(0.095, height * 0.45),
    new THREE.Vector2(0.084, height - 0.34),
    new THREE.Vector2(0.106, height - 0.28),
    new THREE.Vector2(0.092, height - 0.23),
    new THREE.Vector2(0.128, height - 0.16),
    new THREE.Vector2(0.118, height - 0.12),
    new THREE.Vector2(0.158, height - 0.06),
    new THREE.Vector2(0.158, height),
  ];
  return new THREE.LatheGeometry(pts, 20);
}

function createTurnedBalusterGeo(): THREE.LatheGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.032, 0),
    new THREE.Vector2(0.032, 0.07),
    new THREE.Vector2(0.018, 0.15),
    new THREE.Vector2(0.038, 0.34),
    new THREE.Vector2(0.02, 0.56),
    new THREE.Vector2(0.03, 0.72),
    new THREE.Vector2(0.032, 0.82),
  ];
  return new THREE.LatheGeometry(pts, 12);
}

// Carved Tudor arched corner spandrel framing top corners of bookcase alcoves
function createTudorSpandrelGeo(): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(0.36, 0);
  shape.quadraticCurveTo(0.08, -0.04, 0, -0.34);
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, {
    depth: 0.06,
    bevelEnabled: true,
    bevelThickness: 0.012,
    bevelSize: 0.012,
    bevelSegments: 2,
  });
}

// Carved Classical S-Scroll Oak Corbel Bracket (replaces flat rectangular box!)
function createScrollCorbelGeo(): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(0.16, 0);
  shape.bezierCurveTo(0.16, -0.08, 0.11, -0.1, 0.09, -0.17);
  shape.bezierCurveTo(0.07, -0.23, 0.04, -0.28, 0, -0.3);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.076,
    bevelEnabled: true,
    bevelThickness: 0.01,
    bevelSize: 0.01,
    bevelSegments: 2,
  });
  geo.rotateY(-Math.PI / 2);
  geo.translate(0.038, 0, 0);
  return geo;
}

// Classical Stepped Ogee Crown Cornice Molding spanning across bay width
function createOgeeCorniceGeo(width: number): THREE.ExtrudeGeometry {
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.lineTo(0.08, 0);
  s.lineTo(0.08, 0.035);
  s.bezierCurveTo(0.12, 0.04, 0.14, 0.09, 0.2, 0.11);
  s.lineTo(0.24, 0.115);
  s.lineTo(0.24, 0.155);
  s.lineTo(0, 0.155);
  s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: width,
    bevelEnabled: false,
  });
  // Extrude runs along +Z; rotateY(-PI/2) maps shape +X -> world +Z (overhanging forward) and depth -> X
  geo.rotateY(-Math.PI / 2);
  geo.translate(width / 2, 0, 0);
  // Normalize UVs so aged oak woodgrain runs horizontally along the cornice width (zero vertical stretching!)
  const posAttr = geo.attributes.position;
  const uvAttr = geo.attributes.uv;
  for (let i = 0; i < posAttr.count; i++) {
    const px = posAttr.getX(i);
    const py = posAttr.getY(i);
    const pz = posAttr.getZ(i);
    uvAttr.setXY(i, (px + width * 0.5) * 0.35, (py + pz) * 1.1);
  }
  uvAttr.needsUpdate = true;
  return geo;
}

// Machined 6-step turned brass wall rosette canopy (LatheGeometry — zero flat disc look!)
function createLampRosetteGeo(): THREE.LatheGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.056, 0),
    new THREE.Vector2(0.056, 0.008),
    new THREE.Vector2(0.046, 0.012),
    new THREE.Vector2(0.044, 0.018),
    new THREE.Vector2(0.03, 0.024),
    new THREE.Vector2(0.022, 0.034),
    new THREE.Vector2(0.014, 0.036),
    new THREE.Vector2(0.002, 0.038),
  ];
  const geo = new THREE.LatheGeometry(pts, 20);
  geo.rotateX(Math.PI / 2);
  return geo;
}

// Graceful curved brass gooseneck arm entering the BACK-TOP of the shade cleanly
function createBrassGooseneckGeo(): THREE.TubeGeometry {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0.025),
    new THREE.Vector3(0, 0.068, 0.12),
    new THREE.Vector3(0, 0.072, 0.25),
    new THREE.Vector3(0, 0.028, 0.34),
  ]);
  return new THREE.TubeGeometry(curve, 18, 0.011, 10, false);
}

// Properly Oriented Solid Brass Museum Picture-Light Cowl Shade:
// Closed solid antique-brass arch across the ENTIRE top (+Y) & front (+Z) facing the user;
// open ONLY downward (-Y) & slightly back (-Z) toward the books — NEVER exposes a stark white bulb!
function createMuseumLampShadeGeo(length = 0.44): THREE.ExtrudeGeometry {
  const outerR = 0.038;
  const innerR = 0.031;
  // Angle in (Z, Y) plane: 0 = +Z (front), PI/2 = +Y (top), PI = -Z (back), -PI/2 = -Y (bottom)
  // Cover from -0.45 rad (well below front horizon) over the top to +2.45 rad (rear-down lip)
  const startA = -0.45;
  const endA = 2.45;
  const steps = 18;
  const shape = new THREE.Shape();

  for (let i = 0; i <= steps; i++) {
    const a = startA + (i / steps) * (endA - startA);
    const x = Math.cos(a) * outerR;
    const y = Math.sin(a) * outerR;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  for (let i = steps; i >= 0; i--) {
    const a = startA + (i / steps) * (endA - startA);
    const x = Math.cos(a) * innerR;
    const y = Math.sin(a) * innerR;
    shape.lineTo(x, y);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: length,
    bevelEnabled: true,
    bevelThickness: 0.004,
    bevelSize: 0.003,
    bevelSegments: 2,
  });
  // Rotate so shape's +X becomes +Z (front) and extrusion length runs along X
  geo.rotateY(-Math.PI / 2);
  geo.translate(length / 2, 0, 0);
  return geo;
}

// Turned brass stepped end-cap closing the cowl ends cleanly
function createLampEndCapGeo(): THREE.LatheGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.039, 0),
    new THREE.Vector2(0.039, 0.01),
    new THREE.Vector2(0.031, 0.015),
    new THREE.Vector2(0.018, 0.018),
    new THREE.Vector2(0.008, 0.024),
    new THREE.Vector2(0.001, 0.025),
  ];
  const geo = new THREE.LatheGeometry(pts, 18);
  geo.rotateZ(-Math.PI / 2);
  return geo;
}

// Curved 3D spine front surface (convex arc so light wraps organically across the leather)
function createCurvedSpineGeo(
  width: number,
  height: number,
  arcDepth = 0.02,
): THREE.BufferGeometry {
  const segsX = 10;
  const geo = new THREE.PlaneGeometry(width, height, segsX, 1);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const nx = x / (width * 0.5); // -1 .. +1
    const zCurve = Math.cos(nx * (Math.PI * 0.5)) * arcDepth;
    pos.setZ(i, zCurve);
  }
  geo.computeVertexNormals();
  return geo;
}

// Solid Curved Leather Headcap / Tailcap closing the top & bottom of the arched spine (zero hollow gaps!)
function createCurvedSpineCapGeo(
  width: number,
  arcDepth = 0.02,
): THREE.ExtrudeGeometry {
  const halfW = width * 0.5;
  const shape = new THREE.Shape();
  shape.moveTo(-halfW, 0);
  const steps = 10;
  for (let i = 0; i <= steps; i++) {
    const nx = -1 + (i / steps) * 2;
    const x = nx * halfW;
    const z = Math.cos(nx * (Math.PI * 0.5)) * arcDepth;
    shape.lineTo(x, z);
  }
  shape.lineTo(halfW, 0);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.012,
    bevelEnabled: false,
  });
  // Shape lies in XY; map shape's Y -> world +Z and extrude depth -> world Y
  geo.rotateX(Math.PI / 2);
  return geo;
}

// TRUE CURVED 3D Leather Binding Cord that hugs the EXACT spine arc (ZERO sticking-out rods from ANY angle!)
function createCurvedSpineCordGeo(
  width: number,
  arcDepth = 0.02,
  radius = 0.0046,
): THREE.TubeGeometry {
  const halfW = width * 0.475;
  const pts: THREE.Vector3[] = [];
  const segs = 10;
  for (let i = 0; i <= segs; i++) {
    const nx = -1 + (i / segs) * 2;
    const x = nx * halfW;
    const z = Math.cos(nx * (Math.PI * 0.5)) * (arcDepth + 0.0018);
    pts.push(new THREE.Vector3(x, 0, z));
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  return new THREE.TubeGeometry(curve, 12, radius, 8, false);
}

// ---------- Fallback 2D Bookcase (No-WebGL Safe Mode) ----------

const FallbackBookcase: React.FC<{
  shelf: ShelfUnit | null;
  perTier: number;
  highlightedDiaryIds: Set<string>;
  hoveredDiaryId: string | null;
  onHoverDiary: (id: string | null) => void;
  onSelectDiary: (diary: LibraryDiary, rect: BookOriginRect) => void;
}> = ({
  shelf,
  perTier,
  highlightedDiaryIds,
  hoveredDiaryId,
  onHoverDiary,
  onSelectDiary,
}) => {
  if (!shelf) return null;
  const tiers = chunkItems(shelf.diaries, perTier);
  return (
    <div className={styles.fallbackStage} data-testid="library-fallback-shelf">
      <div className={styles.fallbackCabinet}>
        <div className={styles.fallbackHeader}>
          <span className={styles.fallbackChannel}>#{shelf.channelName}</span>
          {shelf.totalShelvesInChannel > 1 && (
            <span className={styles.fallbackShelfCount}>
              棚 {shelf.shelfIndexInChannel + 1} / {shelf.totalShelvesInChannel}
            </span>
          )}
        </div>
        {tiers.map((tierBooks, tIdx) => (
          <div key={tIdx} className={styles.fallbackTier}>
            <div className={styles.fallbackRow}>
              {tierBooks.map((diary) => {
                const visual = bookVisualFor(diary);
                const isMatch = highlightedDiaryIds.has(diary.id);
                const isHovered = hoveredDiaryId === diary.id;
                return (
                  <button
                    key={diary.id}
                    type="button"
                    className={`${styles.fallbackSpine} ${
                      isMatch ? styles.fallbackSpineHighlighted : ""
                    } ${isHovered ? styles.fallbackSpineHovered : ""}`}
                    style={{
                      background: `linear-gradient(90deg, ${visual.palette.dark} 0%, ${visual.palette.light} 22%, ${visual.palette.base} 60%, ${visual.palette.dark} 100%)`,
                      color: visual.palette.text,
                      height: `${Math.round(visual.heightRatio * 100)}%`,
                      flexGrow: visual.widthGrow,
                    }}
                    onMouseEnter={() => onHoverDiary(diary.id)}
                    onFocus={() => onHoverDiary(diary.id)}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      onSelectDiary(diary, {
                        left: r.left,
                        top: r.top,
                        width: r.width,
                        height: r.height,
                      });
                    }}
                  >
                    <span className={styles.fallbackSpineDate}>
                      {shortDateCode(diary.date)}
                    </span>
                    <span className={styles.fallbackSpineTitle}>
                      {smartSpineTitle(diary, 10)}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className={styles.fallbackPlank} />
          </div>
        ))}
      </div>
    </div>
  );
};

// ---------- Main Museum-Grade Full-3D Duke Humfrey Library Scene ----------

const LibraryScene3D: React.FC<LibraryScene3DProps> = ({
  shelves,
  activeShelfIndex,
  perTier,
  theme,
  highlightedDiaryIds,
  hoveredDiaryId,
  pullingDiaryId,
  returningDiaryId,
  readerOpen,
  onHoverDiary,
  onSelectDiary,
  onSelectShelf,
  onSwipeShelf,
  onSlotRectLookupReady,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [webglFailed, setWebglFailed] = useState(false);

  const propsRef = useRef({
    shelves,
    activeShelfIndex,
    perTier,
    theme,
    highlightedDiaryIds,
    hoveredDiaryId,
    pullingDiaryId,
    returningDiaryId,
    readerOpen,
    onHoverDiary,
    onSelectDiary,
    onSelectShelf,
    onSwipeShelf,
  });
  propsRef.current = {
    shelves,
    activeShelfIndex,
    perTier,
    theme,
    highlightedDiaryIds,
    hoveredDiaryId,
    pullingDiaryId,
    returningDiaryId,
    readerOpen,
    onHoverDiary,
    onSelectDiary,
    onSelectShelf,
    onSwipeShelf,
  };

  const shelvesSignature = useMemo(
    () =>
      `${perTier}|` +
      shelves
        .map((s) => `${s.key}:${s.diaries.map((d) => d.id).join(",")}`)
        .join("|"),
    [shelves, perTier],
  );

  const camAnimRef = useRef<{
    active: boolean;
    startTime: number;
    duration: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromLook: THREE.Vector3;
    toLook: THREE.Vector3;
    travelDist: number;
  }>({
    active: false,
    startTime: 0,
    duration: 720,
    fromPos: new THREE.Vector3(0, 1.8, 5.5),
    toPos: new THREE.Vector3(0, 1.8, 5.5),
    fromLook: new THREE.Vector3(0, 1.66, 0),
    toLook: new THREE.Vector3(0, 1.66, 0),
    travelDist: 0,
  });

  const handleRef = useRef<{
    camera: THREE.PerspectiveCamera;
    moveCameraToShelf: (idx: number, instant: boolean) => void;
    updateTheme: (mode: "light" | "dark") => void;
    wake: () => void;
  } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || shelves.length === 0) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: "high-performance",
      });
    } catch {
      setWebglFailed(true);
      return;
    }

    if (!renderer.getContext()) {
      renderer.dispose();
      setWebglFailed(true);
      return;
    }

    setWebglFailed(false);
    const disposables: Array<{ dispose: () => void }> = [];
    const track = <T extends { dispose: () => void }>(item: T): T => {
      disposables.push(item);
      return item;
    };

    const width = Math.max(container.clientWidth, 300);
    const height = Math.max(container.clientHeight, 260);
    const aspect = width / height;
    const isNarrow = width < 640;
    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    renderer.setPixelRatio(
      Math.min(window.devicePixelRatio || 1, isNarrow ? 2 : 2),
    );
    renderer.setSize(width, height, false);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure =
      propsRef.current.theme === "dark" ? 1.08 : 1.14;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.className = styles.sceneCanvas;
    renderer.domElement.setAttribute("data-testid", "library-3d-canvas");

    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const isDarkInit = propsRef.current.theme === "dark";
    scene.background = new THREE.Color(isDarkInit ? "#120f0c" : "#e5ddd0");
    scene.fog = new THREE.FogExp2(
      isDarkInit ? "#120f0c" : "#e2d9cb",
      isDarkInit ? 0.025 : 0.014,
    );

    // Subtle PMREM RoomEnvironment for realistic metallic brass & varnished oak reflections
    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = track(pmrem.fromScene(roomEnv, 0.05));
    roomEnv.dispose();
    pmrem.dispose();
    scene.environment = envRT.texture;
    scene.environmentIntensity = isDarkInit ? 0.28 : 0.5;

    const FOV = 44;
    const camera = new THREE.PerspectiveCamera(FOV, aspect, 0.1, 120);

    // ----- Aged English Oak PBR (Diffuse + True Tangent-Space Normal + Roughness) -----
    const oakLight = createAgedOakPBR("#543825", "#27180e", "#76533a", 6, 512);
    const oakDark = createAgedOakPBR("#302015", "#160e08", "#4a3222", 6, 512);
    const darkOakLight = createAgedOakPBR(
      "#3b2619",
      "#1a1009",
      "#593b27",
      4,
      512,
    );
    const darkOakDark = createAgedOakPBR(
      "#21160e",
      "#0e0905",
      "#352317",
      4,
      512,
    );
    const floorLight = createAgedOakPBR("#7b5637", "#4a311c", "#9d734e", 10, 512);
    const floorDark = createAgedOakPBR("#402918", "#20130b", "#5b3c25", 10, 512);

    for (const set of [
      oakLight,
      oakDark,
      darkOakLight,
      darkOakDark,
      floorLight,
      floorDark,
    ]) {
      track(set.map);
      track(set.normal);
      track(set.roughness);
    }

    // Shared Tactile Bookbinding PBR Normal+Roughness Maps (Leather / Linen / Cloth)
    const leatherPBR = createSharedBindingPBR("leather");
    const linenPBR = createSharedBindingPBR("linen");
    const clothPBR = createSharedBindingPBR("cloth");
    for (const bp of [leatherPBR, linenPBR, clothPBR]) {
      track(bp.normal);
      track(bp.roughness);
    }
    const bindingPBRFor = (mat: string) =>
      mat === "leather" ? leatherPBR : mat === "linen" ? linenPBR : clothPBR;

    const totalBays = Math.max(shelves.length, 3);
    const leftPadBays = 2;
    const rightPadBays = 2;
    const minX = -leftPadBays * BAY_STEP_X - BAY_STEP_X * 0.6;
    const maxX =
      (totalBays - 1 + rightPadBays) * BAY_STEP_X + BAY_STEP_X * 0.6;
    const spanX = maxX - minX;
    const midX = (minX + maxX) / 2;

    const floorRepX = Math.max(6, Math.round(spanX / 3));
    for (const f of [floorLight, floorDark]) {
      f.map.repeat.set(floorRepX, 4);
      f.normal.repeat.set(floorRepX, 4);
      f.roughness.repeat.set(floorRepX, 4);
    }

    const oakMat = track(
      new THREE.MeshStandardMaterial({
        map: isDarkInit ? oakDark.map : oakLight.map,
        normalMap: isDarkInit ? oakDark.normal : oakLight.normal,
        normalScale: new THREE.Vector2(0.85, 0.85),
        roughnessMap: isDarkInit ? oakDark.roughness : oakLight.roughness,
        roughness: 0.72,
        metalness: 0.06,
      }),
    );
    const darkOakMat = track(
      new THREE.MeshStandardMaterial({
        map: isDarkInit ? darkOakDark.map : darkOakLight.map,
        normalMap: isDarkInit ? darkOakDark.normal : darkOakLight.normal,
        normalScale: new THREE.Vector2(0.95, 0.95),
        roughnessMap: isDarkInit
          ? darkOakDark.roughness
          : darkOakLight.roughness,
        roughness: 0.62,
        metalness: 0.08,
      }),
    );

    const wainscotTexLight = track(createWainscotBackTexture(false));
    const wainscotTexDark = track(createWainscotBackTexture(true));
    const alcoveBackMat = track(
      new THREE.MeshStandardMaterial({
        map: isDarkInit ? wainscotTexDark : wainscotTexLight,
        roughness: 0.84,
        metalness: 0.04,
      }),
    );

    const floorMat = track(
      new THREE.MeshStandardMaterial({
        map: isDarkInit ? floorDark.map : floorLight.map,
        normalMap: isDarkInit ? floorDark.normal : floorLight.normal,
        normalScale: new THREE.Vector2(0.55, 0.55),
        roughnessMap: isDarkInit ? floorDark.roughness : floorLight.roughness,
        roughness: 0.28,
        metalness: 0.14,
      }),
    );

    // Rich Machined Antique Brass & Smoked Cast Bronze (authentic metallic reflections via PMREM)
    const antiqueBrassMat = track(
      new THREE.MeshStandardMaterial({
        color: "#b08f54",
        roughness: 0.26,
        metalness: 0.9,
      }),
    );
    const darkBronzeMat = track(
      new THREE.MeshStandardMaterial({
        color: "#433423",
        roughness: 0.34,
        metalness: 0.84,
      }),
    );
    const lampInnerMat = track(
      new THREE.MeshStandardMaterial({
        color: "#e6b86a",
        emissive: new THREE.Color(isDarkInit ? "#ffbe6b" : "#ffe0a8"),
        emissiveIntensity: isDarkInit ? 1.5 : 0.75,
        roughness: 0.4,
        metalness: 0.2,
      }),
    );

    const pageEdgeTex = track(createPaperEdgeTexture());
    const pageEdgeMat = track(
      new THREE.MeshStandardMaterial({
        map: pageEdgeTex,
        roughness: 0.92,
        metalness: 0,
      }),
    );

    const ceilingTexLight = track(createCofferedCeilingTexture(false));
    ceilingTexLight.repeat.set(Math.max(4, Math.round(spanX / 3.4)), 3);
    const ceilingTexDark = track(createCofferedCeilingTexture(true));
    ceilingTexDark.repeat.set(Math.max(4, Math.round(spanX / 3.4)), 3);
    const ceilingMat = track(
      new THREE.MeshStandardMaterial({
        map: isDarkInit ? ceilingTexDark : ceilingTexLight,
        roughness: 0.76,
        metalness: 0.04,
      }),
    );

    const winTexLight = track(createGothicWindowTexture(false));
    const winTexDark = track(createGothicWindowTexture(true));
    const winMat = track(
      new THREE.MeshBasicMaterial({
        map: isDarkInit ? winTexDark : winTexLight,
      }),
    );

    // ----- Grand Bodleian Architectural Shell -----
    const floorMesh = new THREE.Mesh(
      track(new THREE.PlaneGeometry(spanX + 10, 14)),
      floorMat,
    );
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(midX, 0, 5.2);
    floorMesh.receiveShadow = true;
    scene.add(floorMesh);

    const ceilingMesh = new THREE.Mesh(
      track(new THREE.PlaneGeometry(spanX + 10, 14)),
      ceilingMat,
    );
    ceilingMesh.rotation.x = Math.PI / 2;
    ceilingMesh.position.set(midX, CEILING_Y, 5.2);
    scene.add(ceilingMesh);

    const upperWallMat = track(
      new THREE.MeshStandardMaterial({
        color: isDarkInit ? "#1c1611" : "#d8d0c2",
        roughness: 0.9,
      }),
    );
    const backWall = new THREE.Mesh(
      track(new THREE.PlaneGeometry(spanX + 10, CEILING_Y + 0.5)),
      upperWallMat,
    );
    backWall.position.set(midX, CEILING_Y / 2, -0.58);
    scene.add(backWall);

    // 2nd-Floor Gallery Walkway, Balustrade & Upper Shelves
    const galleryDeck = new THREE.Mesh(
      track(new THREE.BoxGeometry(spanX + 4, 0.24, 1.38)),
      darkOakMat,
    );
    galleryDeck.position.set(midX, GALLERY_Y, 0.02);
    galleryDeck.receiveShadow = true;
    scene.add(galleryDeck);

    const galleryTopRail = new THREE.Mesh(
      track(new RoundedBoxGeometry(spanX + 4, 0.09, 0.12, 2, 0.015)),
      darkOakMat,
    );
    galleryTopRail.position.set(midX, GALLERY_Y + 0.94, 0.64);
    scene.add(galleryTopRail);

    const galleryBotRail = new THREE.Mesh(
      track(new THREE.BoxGeometry(spanX + 4, 0.08, 0.11)),
      darkOakMat,
    );
    galleryBotRail.position.set(midX, GALLERY_Y + 0.12, 0.64);
    scene.add(galleryBotRail);

    const balusterGeo = track(createTurnedBalusterGeo());
    const balusterMatrices: THREE.Matrix4[] = [];
    const tmpM = new THREE.Matrix4();
    for (let bx = minX; bx <= maxX; bx += 0.34) {
      tmpM.makeTranslation(bx, GALLERY_Y + 0.12, 0.64);
      balusterMatrices.push(tmpM.clone());
    }
    const balusterInst = new THREE.InstancedMesh(
      balusterGeo,
      darkOakMat,
      balusterMatrices.length,
    );
    balusterMatrices.forEach((m, i) => balusterInst.setMatrixAt(i, m));
    balusterInst.instanceMatrix.needsUpdate = true;
    scene.add(balusterInst);

    const upperShelfYs = [GALLERY_Y + 0.44, GALLERY_Y + 1.14, GALLERY_Y + 1.84];
    const upperPlankGeo = track(new THREE.BoxGeometry(spanX + 2, 0.06, 0.42));
    for (const uy of upperShelfYs) {
      const plank = new THREE.Mesh(upperPlankGeo, oakMat);
      plank.position.set(midX, uy, -0.34);
      scene.add(plank);
    }

    const decorBooks: Array<{ matrix: THREE.Matrix4; color: THREE.Color }> = [];
    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    const tmpScale = new THREE.Vector3();

    for (let b = -leftPadBays; b < totalBays + rightPadBays; b++) {
      if (Math.abs(b) % 2 === 1) {
        const winMesh = new THREE.Mesh(
          track(new THREE.PlaneGeometry(1.78, 2.42)),
          winMat,
        );
        winMesh.position.set(bayCenterX(b), GALLERY_Y + 1.52, -0.54);
        scene.add(winMesh);
      } else {
        for (const uy of upperShelfYs) {
          let cx = bayCenterX(b) - BAY_WIDTH * 0.48;
          const endX = bayCenterX(b) + BAY_WIDTH * 0.48;
          let idx = 0;
          while (cx < endX - 0.14) {
            const h = hashString(`upbk:${b}:${uy}:${idx++}`);
            const bw = 0.08 + (h % 6) * 0.015;
            const bh = 0.38 + ((h >>> 4) % 10) * 0.017;
            const bd = 0.28 + ((h >>> 8) % 4) * 0.018;
            const pal = SPINE_PALETTES[h % SPINE_PALETTES.length];
            tmpPos.set(cx + bw / 2, uy + 0.03 + bh / 2, -0.32);
            tmpQuat.identity();
            tmpScale.set(bw * 0.92, bh, bd);
            tmpM.compose(tmpPos, tmpQuat, tmpScale);
            decorBooks.push({
              matrix: tmpM.clone(),
              color: new THREE.Color(pal.base),
            });
            cx += bw + 0.008;
          }
        }
      }
    }

    // ----- Reusable Precision Carved Joinery, 3D Bronze Frame & Museum Brass Lamp Geometries -----
    const colGeo = track(createOrnateColumnGeo(GALLERY_Y - 0.08));
    const colPlinthGeo = track(new RoundedBoxGeometry(0.4, 0.24, 0.4, 2, 0.02));
    const finialGeo = track(new THREE.SphereGeometry(0.072, 14, 14));
    const ceilingBeamGeo = track(new THREE.BoxGeometry(0.32, 0.38, 12));

    const sideStileGeo = track(
      new RoundedBoxGeometry(0.16, BAY_HEIGHT + 0.24, 0.58, 2, 0.016),
    );
    const architraveGeo = track(
      new RoundedBoxGeometry(BAY_WIDTH + 0.32, 0.075, 0.62, 2, 0.01),
    );
    const friezeGeo = track(
      new RoundedBoxGeometry(BAY_WIDTH + 0.32, 0.34, 0.58, 2, 0.012),
    );
    const ogeeCorniceGeo = track(createOgeeCorniceGeo(BAY_WIDTH + 0.48));
    // Finer chamfered dentil blocks tucked deeply into cornice shadow
    const dentilGeo = track(
      new RoundedBoxGeometry(0.038, 0.044, 0.046, 2, 0.006),
    );
    const spandrelGeo = track(createTudorSpandrelGeo());
    const scrollCorbelGeo = track(createScrollCorbelGeo());

    const plinthGeo = track(
      new RoundedBoxGeometry(BAY_WIDTH + 0.36, BAY_BASE_Y, 0.64, 2, 0.018),
    );
    const plinthLipGeo = track(
      new RoundedBoxGeometry(BAY_WIDTH + 0.44, 0.06, 0.7, 2, 0.012),
    );
    const shelfPlankGeo = track(
      new RoundedBoxGeometry(BAY_WIDTH + 0.02, 0.078, 0.56, 2, 0.012),
    );
    const shelfBeadGeo = track(
      new THREE.CylinderGeometry(0.015, 0.015, BAY_WIDTH, 10),
    );
    shelfBeadGeo.rotateZ(Math.PI / 2);
    const bayBackGeo = track(new THREE.PlaneGeometry(BAY_WIDTH, BAY_HEIGHT));

    // Sculpted Antique-Brass Museum Gallery Light (solid curved cowl facing camera, open ONLY downward!)
    const lampRosetteGeo = track(createLampRosetteGeo());
    const lampBackShadowGeo = track(
      new THREE.CylinderGeometry(0.062, 0.064, 0.008, 18),
    );
    lampBackShadowGeo.rotateX(Math.PI / 2);
    const gooseneckGeo = track(createBrassGooseneckGeo());
    const lampKnuckleGeo = track(new THREE.SphereGeometry(0.019, 12, 12));
    const lampShadeGeo = track(createMuseumLampShadeGeo(0.42));
    const lampEndCapGeo = track(createLampEndCapGeo());
    const lampInnerEmitterGeo = track(
      new THREE.CylinderGeometry(0.01, 0.01, 0.36, 10),
    );
    lampInnerEmitterGeo.rotateZ(Math.PI / 2);

    // REAL 3D Mitered Cast-Bronze Plaque Frame (4 separate beveled molding rails + 4 brass rivets!)
    const plaqueW = 1.44;
    const plaqueH = 0.29;
    const frameThick = 0.024;
    const frameDepth = 0.036;
    const frameRailHGeo = track(
      new RoundedBoxGeometry(plaqueW + frameThick * 2, frameThick, frameDepth, 2, 0.005),
    );
    const frameRailVGeo = track(
      new RoundedBoxGeometry(frameThick, plaqueH, frameDepth, 2, 0.005),
    );
    const plaqueBackPlateGeo = track(
      new THREE.BoxGeometry(plaqueW, plaqueH, 0.014),
    );
    const plaqueFaceGeo = track(new THREE.PlaneGeometry(plaqueW - 0.01, plaqueH - 0.01));
    const rivetGeo = track(new THREE.SphereGeometry(0.0075, 10, 10));

    const nameplateRefs: Array<{
      mat: THREE.MeshStandardMaterial;
      shelf: ShelfUnit;
    }> = [];

    const bookRecords = new Map<string, BookRecord3D>();
    const clickableMeshes: THREE.Mesh[] = [];
    const dentilMatrices: THREE.Matrix4[] = [];

    // Helper: Ensure a book's high-DPI front cover texture is created on demand
    const ensureFrontCover = (rec: BookRecord3D) => {
      if (rec.frontCoverReady) return;
      rec.frontCoverReady = true;
      const tex = track(createMuseumFrontCoverTexture(rec.diary, maxAniso));
      rec.frontCoverMat.map = tex;
      rec.frontCoverMat.color.set("#ffffff");
      rec.frontCoverMat.needsUpdate = true;
    };

    // Build continuous bays along +X
    for (let b = -leftPadBays; b < totalBays + rightPadBays; b++) {
      const bx = bayCenterX(b);
      const shelf = b >= 0 && b < shelves.length ? shelves[b] : null;

      // Turned Oak Column + Carved Base + Finial + Ceiling Cross-Beam
      const divX = bx - BAY_STEP_X * 0.5;
      const col = new THREE.Mesh(colGeo, darkOakMat);
      col.position.set(divX, 0, 0.44);
      col.castShadow = true;
      col.receiveShadow = true;
      scene.add(col);

      const cPlinth = new THREE.Mesh(colPlinthGeo, darkOakMat);
      cPlinth.position.set(divX, 0.12, 0.44);
      cPlinth.receiveShadow = true;
      scene.add(cPlinth);

      const finial = new THREE.Mesh(finialGeo, darkOakMat);
      finial.position.set(divX, 0.85, 0.6);
      scene.add(finial);

      const cBeam = new THREE.Mesh(ceilingBeamGeo, darkOakMat);
      cBeam.position.set(divX, CEILING_Y - 0.19, 4.4);
      scene.add(cBeam);

      // Recessed Wainscot Oak Backboard
      const back = new THREE.Mesh(bayBackGeo, alcoveBackMat);
      back.position.set(bx, BAY_BASE_Y + BAY_HEIGHT / 2, -0.27);
      back.receiveShadow = true;
      scene.add(back);

      // Stepped Plinth Base
      const plinth = new THREE.Mesh(plinthGeo, darkOakMat);
      plinth.position.set(bx, BAY_BASE_Y / 2, 0);
      plinth.receiveShadow = true;
      scene.add(plinth);

      const plinthLip = new THREE.Mesh(plinthLipGeo, oakMat);
      plinthLip.position.set(bx, BAY_BASE_Y - 0.02, 0.02);
      scene.add(plinthLip);

      // Classical Carved Oak Entablature (Architrave -> Frieze -> Chamfered Dentils -> Ogee Crown)
      const architrave = new THREE.Mesh(architraveGeo, oakMat);
      architrave.position.set(bx, CROWN_Y - 0.2, 0.02);
      architrave.castShadow = true;
      scene.add(architrave);

      const frieze = new THREE.Mesh(friezeGeo, darkOakMat);
      frieze.position.set(bx, CROWN_Y, 0.01);
      frieze.receiveShadow = true;
      scene.add(frieze);

      const ogee = new THREE.Mesh(ogeeCorniceGeo, oakMat);
      ogee.position.set(bx, CROWN_Y + 0.17, 0.28);
      ogee.castShadow = true;
      scene.add(ogee);

      // Finely scaled chamfered dentils recessed cleanly beneath the ogee overhang
      for (let dx = -BAY_WIDTH / 2 - 0.12; dx <= BAY_WIDTH / 2 + 0.12; dx += 0.095) {
        tmpM.makeTranslation(bx + dx, CROWN_Y + 0.152, 0.325);
        dentilMatrices.push(tmpM.clone());
      }

      // Fluted Side Stiles, Carved S-Scroll Corbels & Tudor Arched Spandrels
      for (const sx of [-1, 1] as const) {
        const stile = new THREE.Mesh(sideStileGeo, oakMat);
        stile.position.set(
          bx + sx * (BAY_WIDTH / 2 + 0.08),
          BAY_BASE_Y + BAY_HEIGHT / 2 + 0.06,
          0,
        );
        stile.castShadow = true;
        stile.receiveShadow = true;
        scene.add(stile);

        const corbel = new THREE.Mesh(scrollCorbelGeo, darkOakMat);
        corbel.position.set(
          bx + sx * (BAY_WIDTH / 2 + 0.08),
          CROWN_Y - 0.22,
          0.28,
        );
        scene.add(corbel);

        const spandrel = new THREE.Mesh(spandrelGeo, darkOakMat);
        spandrel.position.set(
          bx + sx * (BAY_WIDTH / 2 - 0.01),
          BAY_BASE_Y + BAY_HEIGHT - 0.01,
          0.22,
        );
        if (sx === 1) spandrel.scale.x = -1;
        scene.add(spandrel);
      }

      // Two Beveled Solid Oak Shelf Planks with Turned Front Molding Bead
      for (const ty of TIER_Y) {
        const plank = new THREE.Mesh(shelfPlankGeo, oakMat);
        plank.position.set(bx, ty - 0.039, 0);
        plank.castShadow = true;
        plank.receiveShadow = true;
        scene.add(plank);

        const bead = new THREE.Mesh(shelfBeadGeo, darkOakMat);
        bead.position.set(bx, ty - 0.065, 0.275);
        scene.add(bead);
      }

      // Twin Sculpted Antique-Brass Museum Picture Lights
      for (const lx of [-0.98, 0.98]) {
        const lampGroup = new THREE.Group();
        lampGroup.position.set(bx + lx, CROWN_Y - 0.01, 0.305);

        const shadowRing = new THREE.Mesh(lampBackShadowGeo, darkBronzeMat);
        lampGroup.add(shadowRing);

        const rosette = new THREE.Mesh(lampRosetteGeo, antiqueBrassMat);
        lampGroup.add(rosette);

        const neck = new THREE.Mesh(gooseneckGeo, antiqueBrassMat);
        lampGroup.add(neck);

        // Knuckle joint connecting gooseneck to back-top of curved brass cowl
        const knuckle = new THREE.Mesh(lampKnuckleGeo, darkBronzeMat);
        knuckle.position.set(0, 0.025, 0.34);
        lampGroup.add(knuckle);

        // Solid curved brass shade cowl (hides bulb completely from eye level!)
        const shade = new THREE.Mesh(lampShadeGeo, antiqueBrassMat);
        shade.position.set(0, -0.006, 0.355);
        lampGroup.add(shade);

        // Stepped turned brass end-caps closing both ends
        const capR = new THREE.Mesh(lampEndCapGeo, darkBronzeMat);
        capR.position.set(0.21, -0.006, 0.355);
        lampGroup.add(capR);

        const capL = new THREE.Mesh(lampEndCapGeo, darkBronzeMat);
        capL.position.set(-0.21, -0.006, 0.355);
        capL.rotation.y = Math.PI;
        lampGroup.add(capL);

        // Subtle warm golden inner diffuser tucked deep inside the brass cowl (hidden from eye-level front view!)
        const emitter = new THREE.Mesh(lampInnerEmitterGeo, lampInnerMat);
        emitter.position.set(0, -0.002, 0.342);
        lampGroup.add(emitter);

        scene.add(lampGroup);
      }

      if (shelf) {
        // REAL 3D Mitered Cast-Bronze & Brass-Riveted Shelf Nameplate
        const plaqueGroup = new THREE.Group();
        plaqueGroup.position.set(bx, CROWN_Y - 0.005, 0.315);

        const backPlate = new THREE.Mesh(plaqueBackPlateGeo, darkBronzeMat);
        plaqueGroup.add(backPlate);

        // 4 real 3D chamfered antique-bronze molding rails
        const topRail = new THREE.Mesh(frameRailHGeo, antiqueBrassMat);
        topRail.position.set(0, plaqueH / 2 + frameThick / 2 - 0.002, 0.01);
        const botRail = new THREE.Mesh(frameRailHGeo, antiqueBrassMat);
        botRail.position.set(0, -plaqueH / 2 - frameThick / 2 + 0.002, 0.01);
        const leftRail = new THREE.Mesh(frameRailVGeo, antiqueBrassMat);
        leftRail.position.set(-plaqueW / 2 - frameThick / 2 + 0.002, 0, 0.01);
        const rightRail = new THREE.Mesh(frameRailVGeo, antiqueBrassMat);
        rightRail.position.set(plaqueW / 2 + frameThick / 2 - 0.002, 0, 0.01);
        plaqueGroup.add(topRail, botRail, leftRail, rightRail);

        // 4 tiny 3D spherical brass corner rivets
        for (const rx of [-plaqueW / 2 + 0.045, plaqueW / 2 - 0.045]) {
          for (const ry of [-plaqueH / 2 + 0.04, plaqueH / 2 - 0.04]) {
            const rivet = new THREE.Mesh(rivetGeo, antiqueBrassMat);
            rivet.position.set(rx, ry, 0.012);
            plaqueGroup.add(rivet);
          }
        }

        const pTex = track(
          createEngravedBronzePlaqueTexture(
            shelf.channelName,
            shelf.shelfIndexInChannel,
            shelf.totalShelvesInChannel,
            isDarkInit,
          ),
        );
        pTex.anisotropy = Math.min(8, maxAniso);
        const pMat = track(
          new THREE.MeshStandardMaterial({
            map: pTex,
            roughness: 0.44,
            metalness: 0.24,
          }),
        );
        nameplateRefs.push({ mat: pMat, shelf });

        const plaqueFace = new THREE.Mesh(plaqueFaceGeo, pMat);
        plaqueFace.position.set(0, 0, 0.01);
        plaqueGroup.add(plaqueFace);
        scene.add(plaqueGroup);

        // Place Precision Multi-Part Curved-Spine 3D Books Filling Shelf Generously for Clear Mobile Readability
        const tiers = chunkItems(shelf.diaries, perTier);
        tiers.forEach((tierDiaries, tierIdx) => {
          const shelfTopY = TIER_Y[tierIdx] ?? TIER_Y[TIER_Y.length - 1];
          const maxSpan = BAY_WIDTH - 0.14;
          const visuals = tierDiaries.map((d) => bookVisualFor(d));
          const weights = visuals.map((v) => v.widthGrow);
          const totalW = weights.reduce((a, c) => a + c, 0);
          const gap = 0.014;
          const unitW = Math.min(
            0.355,
            (maxSpan - Math.max(0, tierDiaries.length - 1) * gap) /
              Math.max(totalW, perTier * 0.96),
          );

          const bookWidths = weights.map((w) =>
            Math.max(0.22, Math.min(0.37, w * unitW)),
          );
          const rowSpan =
            bookWidths.reduce((a, c) => a + c, 0) +
            Math.max(0, tierDiaries.length - 1) * gap;

          let cursorX = bx - rowSpan / 2;

          tierDiaries.forEach((diary, idxInTier) => {
            const visual = visuals[idxInTier];
            const bookW = bookWidths[idxInTier];
            const bookH = 0.6 + visual.heightRatio * 0.24; // 0.787 .. 0.84 (taller, clearer spines!)
            const bookD = 0.42 + (hashString(diary.id) % 6) * 0.016;

            const bp = bindingPBRFor(visual.palette.material);
            const spineMap = track(createCrispBookSpineTexture(diary, maxAniso));

            const spineMat = track(
              new THREE.MeshStandardMaterial({
                map: spineMap,
                normalMap: bp.normal,
                normalScale: new THREE.Vector2(0.55, 0.55),
                roughnessMap: bp.roughness,
                roughness: 0.72,
                metalness: 0.14,
                emissive: new THREE.Color("#000000"),
                emissiveIntensity: 0,
              }),
            );
            const frontCoverMat = track(
              new THREE.MeshStandardMaterial({
                color: visual.palette.base,
                normalMap: bp.normal,
                normalScale: new THREE.Vector2(0.5, 0.5),
                roughnessMap: bp.roughness,
                roughness: 0.66,
                metalness: 0.1,
                emissive: new THREE.Color("#000000"),
                emissiveIntensity: 0,
              }),
            );
            const boardMat = track(
              new THREE.MeshStandardMaterial({
                color: visual.palette.dark,
                normalMap: bp.normal,
                normalScale: new THREE.Vector2(0.4, 0.4),
                roughness: 0.74,
                metalness: 0.06,
              }),
            );
            const cordMat = track(
              new THREE.MeshStandardMaterial({
                color: visual.palette.base,
                normalMap: bp.normal,
                normalScale: new THREE.Vector2(0.45, 0.45),
                roughness: 0.56,
                metalness: 0.12,
              }),
            );
            const headbandMat = track(
              new THREE.MeshStandardMaterial({
                color: visual.palette.headband,
                roughness: 0.85,
              }),
            );

            const bookGroup = new THREE.Group();
            const shadowMeshes: THREE.Mesh[] = [];

            // 1. Inset Cream Layered Page Block (visibly recessed inside beveled hardcover overhang)
            const pageBlockW = Math.max(0.075, bookW - 0.036);
            const pageBlockH = bookH - 0.034;
            const pageBlockD = bookD - 0.026;
            const pageBlockMesh = new THREE.Mesh(
              track(new THREE.BoxGeometry(pageBlockW, pageBlockH, pageBlockD)),
              pageEdgeMat,
            );
            pageBlockMesh.position.set(0, 0, -0.008);
            pageBlockMesh.receiveShadow = true;
            bookGroup.add(pageBlockMesh);

            // 2. Beveled Front Hardcover Board (+X face — turns toward camera on pull-out)
            const boardThick = 0.016;
            const frontBoard = new THREE.Mesh(
              track(new RoundedBoxGeometry(boardThick, bookH, bookD, 2, 0.004)),
              [
                frontCoverMat,
                boardMat,
                boardMat,
                boardMat,
                boardMat,
                boardMat,
              ],
            );
            frontBoard.position.set(bookW / 2 - boardThick / 2, 0, 0);
            frontBoard.receiveShadow = true;
            shadowMeshes.push(frontBoard);
            bookGroup.add(frontBoard);

            // 3. Beveled Back Hardcover Board (-X face)
            const backBoard = new THREE.Mesh(
              track(new RoundedBoxGeometry(boardThick, bookH, bookD, 2, 0.004)),
              boardMat,
            );
            backBoard.position.set(-bookW / 2 + boardThick / 2, 0, 0);
            backBoard.receiveShadow = true;
            shadowMeshes.push(backBoard);
            bookGroup.add(backBoard);

            // 4. Curved 3D Leather Spine Shell (+Z facing outward — solid with top/bottom headcaps!)
            const spineCurveDepth = 0.021;
            const spineZBase = bookD / 2 - 0.006;
            const curvedSpineGeo = track(
              createCurvedSpineGeo(bookW, bookH, spineCurveDepth),
            );
            const curvedSpineMesh = new THREE.Mesh(curvedSpineGeo, spineMat);
            curvedSpineMesh.position.set(0, 0, spineZBase);
            curvedSpineMesh.receiveShadow = true;
            shadowMeshes.push(curvedSpineMesh);
            bookGroup.add(curvedSpineMesh);

            // Solid curved top & bottom leather spine caps (eliminates hollow arch seam!)
            const capGeo = track(createCurvedSpineCapGeo(bookW, spineCurveDepth));
            const topCap = new THREE.Mesh(capGeo, boardMat);
            topCap.position.set(0, bookH / 2, spineZBase);
            bookGroup.add(topCap);
            const botCap = new THREE.Mesh(capGeo, boardMat);
            botCap.position.set(0, -bookH / 2 + 0.012, spineZBase);
            bookGroup.add(botCap);

            // 5. TRUE CURVED 3D Leather Binding Cords hugging the exact convex spine arc (ZERO sticking-out rods!)
            const curvedCordGeo = track(
              createCurvedSpineCordGeo(bookW, spineCurveDepth, 0.0045),
            );
            const cordYs = [
              bookH * 0.435,
              bookH * 0.308,
              -bookH * 0.338,
              -bookH * 0.422,
            ];
            for (const cy of cordYs) {
              const cord = new THREE.Mesh(curvedCordGeo, cordMat);
              cord.position.set(0, cy, spineZBase);
              bookGroup.add(cord);
            }

            // 6. Woven Silk Headband tucked neatly inside top overhang
            const hbGeo = track(
              new THREE.CylinderGeometry(0.008, 0.008, pageBlockW * 0.94, 8),
            );
            hbGeo.rotateZ(Math.PI / 2);
            const hbTop = new THREE.Mesh(hbGeo, headbandMat);
            hbTop.position.set(0, pageBlockH / 2 + 0.002, bookD / 2 - 0.016);
            bookGroup.add(hbTop);

            // 7. Invisible raycast hit-box
            const hitMesh = new THREE.Mesh(
              track(
                new THREE.BoxGeometry(
                  bookW + 0.012,
                  bookH + 0.012,
                  bookD + 0.03,
                ),
              ),
              track(
                new THREE.MeshBasicMaterial({
                  transparent: true,
                  opacity: 0,
                  depthWrite: false,
                }),
              ),
            );
            hitMesh.userData = { diaryId: diary.id, shelfIndex: b };
            bookGroup.add(hitMesh);

            const restWorldPos = new THREE.Vector3(
              cursorX + bookW / 2,
              shelfTopY + bookH / 2 + 0.001,
              0.015 + visual.depthJitter,
            );
            const restRotZ = THREE.MathUtils.degToRad(visual.tiltDeg);
            bookGroup.position.copy(restWorldPos);
            bookGroup.rotation.z = restRotZ;
            scene.add(bookGroup);

            const rec: BookRecord3D = {
              diary,
              shelfIndex: b,
              group: bookGroup,
              hitMesh,
              spineMat,
              frontCoverMat,
              frontCoverReady: false,
              shadowMeshes,
              restWorldPos,
              restRotZ,
              width: bookW,
              height: bookH,
              depth: bookD,
              hoverAmt: 0,
              pullAmt: 0,
            };

            clickableMeshes.push(hitMesh);
            bookRecords.set(diary.id, rec);

            cursorX += bookW + gap;
          });
        });
      } else {
        // Architectural filler books on outer corridor bays
        for (const ty of TIER_Y) {
          let cx = bx - BAY_WIDTH * 0.46;
          const endX = bx + BAY_WIDTH * 0.46;
          let idx = 0;
          while (cx < endX - 0.16) {
            const h = hashString(`padbk:${b}:${ty}:${idx++}`);
            const bw = 0.1 + (h % 6) * 0.02;
            const bh = 0.6 + ((h >>> 4) % 14) * 0.015;
            const bd = 0.38 + ((h >>> 8) % 4) * 0.02;
            const pal = SPINE_PALETTES[h % SPINE_PALETTES.length];
            tmpPos.set(cx + bw / 2, ty + bh / 2 + 0.002, 0.02);
            tmpQuat.identity();
            tmpScale.set(bw * 0.92, bh, bd);
            tmpM.compose(tmpPos, tmpQuat, tmpScale);
            decorBooks.push({
              matrix: tmpM.clone(),
              color: new THREE.Color(pal.base),
            });
            cx += bw + 0.012;
          }
        }
      }
    }

    // Instanced Chamfered Dentils across all cornices
    if (dentilMatrices.length > 0) {
      const dentilInst = new THREE.InstancedMesh(
        dentilGeo,
        darkOakMat,
        dentilMatrices.length,
      );
      dentilMatrices.forEach((m, i) => dentilInst.setMatrixAt(i, m));
      dentilInst.instanceMatrix.needsUpdate = true;
      scene.add(dentilInst);
    }

    // Slender Oak Rolling Library Ladder with antique brass rail hooks
    const ladderGroup = new THREE.Group();
    const lRailGeo = track(new THREE.BoxGeometry(0.048, 4.35, 0.062));
    const lRungGeo = track(new THREE.BoxGeometry(0.4, 0.032, 0.048));
    const lr1 = new THREE.Mesh(lRailGeo, darkOakMat);
    lr1.position.set(-0.19, 2.15, 0);
    lr1.castShadow = true;
    const lr2 = new THREE.Mesh(lRailGeo, darkOakMat);
    lr2.position.set(0.19, 2.15, 0);
    lr2.castShadow = true;
    ladderGroup.add(lr1, lr2);
    for (let r = 0; r < 11; r++) {
      const rung = new THREE.Mesh(lRungGeo, oakMat);
      rung.position.set(0, 0.34 + r * 0.35, 0);
      ladderGroup.add(rung);
    }
    for (const hx of [-0.19, 0.19]) {
      const hook = new THREE.Mesh(
        track(new THREE.TorusGeometry(0.04, 0.011, 8, 14, Math.PI)),
        antiqueBrassMat,
      );
      hook.position.set(hx, 4.34, -0.02);
      hook.rotation.y = Math.PI / 2;
      ladderGroup.add(hook);
    }
    ladderGroup.position.set(bayCenterX(0) + BAY_STEP_X * 0.5, 0, 0.94);
    ladderGroup.rotation.x = -0.17;
    scene.add(ladderGroup);

    // Instanced Decorative Books
    if (decorBooks.length > 0) {
      const dGeo = track(new THREE.BoxGeometry(1, 1, 1));
      const dMat = track(
        new THREE.MeshStandardMaterial({ roughness: 0.72, metalness: 0.05 }),
      );
      const dInst = new THREE.InstancedMesh(dGeo, dMat, decorBooks.length);
      decorBooks.forEach((item, i) => {
        dInst.setMatrixAt(i, item.matrix);
        dInst.setColorAt(i, item.color);
      });
      dInst.instanceMatrix.needsUpdate = true;
      if (dInst.instanceColor) dInst.instanceColor.needsUpdate = true;
      scene.add(dInst);
    }

    // Activate shadow-casting & pre-warm front covers ONLY for books near the active shelf!
    const syncActiveShelfDetail = (activeIdx: number) => {
      bookRecords.forEach((rec) => {
        const near = Math.abs(rec.shelfIndex - activeIdx) <= 1;
        for (const sm of rec.shadowMeshes) {
          sm.castShadow = near;
        }
        if (rec.shelfIndex === activeIdx) {
          ensureFrontCover(rec);
        }
      });
    };

    // ----- Cinematic Warm/Cool Library Lighting + Soft Shadow Caster -----
    const hemiLight = new THREE.HemisphereLight(
      isDarkInit ? "#353c4d" : "#eef4ff",
      isDarkInit ? "#1c130c" : "#6c4e36",
      isDarkInit ? 0.58 : 1.15,
    );
    scene.add(hemiLight);

    const keyDirLight = new THREE.DirectionalLight(
      isDarkInit ? "#7e95c4" : "#fff5e2",
      isDarkInit ? 0.45 : 1.5,
    );
    keyDirLight.castShadow = true;
    keyDirLight.shadow.mapSize.width = 1024;
    keyDirLight.shadow.mapSize.height = 1024;
    keyDirLight.shadow.camera.near = 1;
    keyDirLight.shadow.camera.far = 20;
    keyDirLight.shadow.camera.left = -4.5;
    keyDirLight.shadow.camera.right = 4.5;
    keyDirLight.shadow.camera.top = 4.8;
    keyDirLight.shadow.camera.bottom = -2.2;
    keyDirLight.shadow.bias = -0.0006;
    keyDirLight.shadow.normalBias = 0.016;
    scene.add(keyDirLight);
    scene.add(keyDirLight.target);

    // Twin warm downward museum gallery lights right beneath the active bay's brass cowls
    const lampLightL = new THREE.PointLight(
      isDarkInit ? "#ffca80" : "#ffebd0",
      isDarkInit ? 4.6 : 2.4,
      6.8,
      1.6,
    );
    const lampLightR = new THREE.PointLight(
      isDarkInit ? "#ffca80" : "#ffebd0",
      isDarkInit ? 4.6 : 2.4,
      6.8,
      1.6,
    );
    scene.add(lampLightL, lampLightR);

    // Soft studio fill traveling with camera so pulled book covers always catch warm sheen
    const heroBookLight = new THREE.PointLight(
      isDarkInit ? "#ffdfb0" : "#fff8eb",
      isDarkInit ? 2.2 : 1.15,
      6.5,
      1.7,
    );
    scene.add(heroBookLight);

    // ----- Initial Dead-Center Front-On Camera Pose -----
    const initShelf = Math.max(
      0,
      Math.min(propsRef.current.activeShelfIndex, shelves.length - 1),
    );
    const initPose = cameraPoseForShelf(initShelf, aspect, FOV);
    camera.position.copy(initPose.pos);
    const currentLookAt = initPose.lookAt.clone();
    camera.lookAt(currentLookAt);
    syncActiveShelfDetail(initShelf);

    const placeShelfLights = (cx: number) => {
      keyDirLight.position.set(cx - 2.4, 6.2, 5.4);
      keyDirLight.target.position.set(cx, 1.5, 0);
      lampLightL.position.set(cx - 0.98, CROWN_Y - 0.14, 0.7);
      lampLightR.position.set(cx + 0.98, CROWN_Y - 0.14, 0.7);
    };
    placeShelfLights(bayCenterX(initShelf));
    heroBookLight.position.set(
      initPose.pos.x + 0.4,
      initPose.pos.y + 0.5,
      initPose.pos.z - 0.5,
    );

    // ----- Theme Update Handler -----
    const updateTheme = (mode: "light" | "dark") => {
      const dark = mode === "dark";
      scene.background = new THREE.Color(dark ? "#120f0c" : "#e5ddd0");
      scene.fog = new THREE.FogExp2(
        dark ? "#120f0c" : "#e2d9cb",
        dark ? 0.025 : 0.014,
      );
      renderer.toneMappingExposure = dark ? 1.08 : 1.14;
      scene.environmentIntensity = dark ? 0.28 : 0.5;

      oakMat.map = dark ? oakDark.map : oakLight.map;
      oakMat.normalMap = dark ? oakDark.normal : oakLight.normal;
      oakMat.roughnessMap = dark ? oakDark.roughness : oakLight.roughness;
      oakMat.needsUpdate = true;

      darkOakMat.map = dark ? darkOakDark.map : darkOakLight.map;
      darkOakMat.normalMap = dark ? darkOakDark.normal : darkOakLight.normal;
      darkOakMat.roughnessMap = dark
        ? darkOakDark.roughness
        : darkOakLight.roughness;
      darkOakMat.needsUpdate = true;

      floorMat.map = dark ? floorDark.map : floorLight.map;
      floorMat.normalMap = dark ? floorDark.normal : floorLight.normal;
      floorMat.roughnessMap = dark ? floorDark.roughness : floorLight.roughness;
      floorMat.needsUpdate = true;

      alcoveBackMat.map = dark ? wainscotTexDark : wainscotTexLight;
      alcoveBackMat.needsUpdate = true;
      upperWallMat.color.set(dark ? "#1c1611" : "#d8d0c2");

      ceilingMat.map = dark ? ceilingTexDark : ceilingTexLight;
      ceilingMat.needsUpdate = true;
      winMat.map = dark ? winTexDark : winTexLight;
      winMat.needsUpdate = true;

      hemiLight.color.set(dark ? "#353c4d" : "#eef4ff");
      hemiLight.groundColor.set(dark ? "#1c130c" : "#6c4e36");
      hemiLight.intensity = dark ? 0.58 : 1.15;

      keyDirLight.color.set(dark ? "#7e95c4" : "#fff5e2");
      keyDirLight.intensity = dark ? 0.45 : 1.5;

      lampLightL.color.set(dark ? "#ffca80" : "#ffebd0");
      lampLightR.color.set(dark ? "#ffca80" : "#ffebd0");
      lampLightL.intensity = dark ? 4.6 : 2.4;
      lampLightR.intensity = dark ? 4.6 : 2.4;

      heroBookLight.color.set(dark ? "#ffdfb0" : "#fff8eb");
      heroBookLight.intensity = dark ? 2.2 : 1.15;

      lampInnerMat.emissive.set(dark ? "#ffbe6b" : "#ffe0a8");
      lampInnerMat.emissiveIntensity = dark ? 1.5 : 0.75;

      nameplateRefs.forEach(({ mat, shelf }) => {
        const old = mat.map;
        const fresh = track(
          createEngravedBronzePlaqueTexture(
            shelf.channelName,
            shelf.shelfIndexInChannel,
            shelf.totalShelvesInChannel,
            dark,
          ),
        );
        fresh.anisotropy = Math.min(8, maxAniso);
        mat.map = fresh;
        mat.needsUpdate = true;
        if (old) old.dispose();
      });

      wake();
    };

    // ----- Smooth Walking Camera Along the Library Corridor -----
    const moveCameraToShelf = (idx: number, instant: boolean) => {
      const clamped = Math.max(0, Math.min(shelves.length - 1, idx));
      syncActiveShelfDetail(clamped);
      const target = cameraPoseForShelf(clamped, camera.aspect, FOV);

      if (instant || prefersReducedMotion()) {
        camAnimRef.current.active = false;
        camera.position.copy(target.pos);
        currentLookAt.copy(target.lookAt);
        camera.lookAt(currentLookAt);
        placeShelfLights(bayCenterX(clamped));
        wake();
        return;
      }

      const travelDist = Math.abs(target.pos.x - camera.position.x);
      const duration = Math.min(1100, Math.max(640, 560 + travelDist * 45));
      camAnimRef.current = {
        active: true,
        startTime: performance.now(),
        duration,
        fromPos: camera.position.clone(),
        toPos: target.pos,
        fromLook: currentLookAt.clone(),
        toLook: target.lookAt,
        travelDist,
      };
      wake();
    };

    const lookupBookRect = (diaryId: string): BookOriginRect | null => {
      const rec = bookRecords.get(diaryId);
      if (!rec) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      const center = rec.restWorldPos.clone();
      const topW = center.clone().add(new THREE.Vector3(0, rec.height / 2, 0));
      const botW = center.clone().add(new THREE.Vector3(0, -rec.height / 2, 0));

      const pC = center.project(camera);
      const pT = topW.project(camera);
      const pB = botW.project(camera);

      const cx = rect.left + ((pC.x + 1) / 2) * rect.width;
      const cy = rect.top + ((-pC.y + 1) / 2) * rect.height;
      const hPx = Math.max(
        72,
        Math.min(280, Math.abs(((pB.y - pT.y) / 2) * rect.height)),
      );
      const wPx = Math.max(38, Math.round(hPx * (rec.width / rec.height)));
      return {
        left: cx - wPx / 2,
        top: cy - hPx / 2,
        width: wPx,
        height: hPx,
      };
    };

    onSlotRectLookupReady?.(lookupBookRect);

    // ----- Pointer / Touch Raycasting & Swipe Handling -----
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    let pointerDown: { x: number; y: number; time: number } | null = null;
    let lastHoverId: string | null = null;
    let pointerParallaxX = 0;
    let pointerParallaxY = 0;

    const pickBook = (clientX: number, clientY: number): BookRecord3D | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObjects(clickableMeshes, false);
      if (hits.length === 0) return null;
      const dId = hits[0].object.userData?.diaryId as string | undefined;
      return dId ? bookRecords.get(dId) || null : null;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (propsRef.current.readerOpen || propsRef.current.pullingDiaryId) return;

      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && !prefersReducedMotion()) {
        pointerParallaxX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        pointerParallaxY = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      }

      const rec = pickBook(e.clientX, e.clientY);
      const valid =
        rec && rec.shelfIndex === propsRef.current.activeShelfIndex ? rec : null;
      if (valid) ensureFrontCover(valid);
      renderer.domElement.style.cursor = valid ? "pointer" : "default";
      const nextId = valid ? valid.diary.id : null;
      if (nextId !== lastHoverId) {
        lastHoverId = nextId;
        propsRef.current.onHoverDiary(nextId);
      }
      wake();
    };

    const onPointerLeave = () => {
      renderer.domElement.style.cursor = "default";
      pointerParallaxX = 0;
      pointerParallaxY = 0;
      if (lastHoverId !== null) {
        lastHoverId = null;
        propsRef.current.onHoverDiary(null);
      }
      wake();
    };

    const onPointerDown = (e: PointerEvent) => {
      pointerDown = { x: e.clientX, y: e.clientY, time: performance.now() };
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!pointerDown) return;
      const dx = e.clientX - pointerDown.x;
      const dy = e.clientY - pointerDown.y;
      const dt = performance.now() - pointerDown.time;
      pointerDown = null;

      if (propsRef.current.readerOpen || propsRef.current.pullingDiaryId) return;

      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3 && dt < 700) {
        propsRef.current.onSwipeShelf(dx < 0 ? "next" : "prev");
        return;
      }

      if (Math.hypot(dx, dy) < 14) {
        const rec = pickBook(e.clientX, e.clientY);
        if (!rec) return;
        if (rec.shelfIndex !== propsRef.current.activeShelfIndex) {
          propsRef.current.onSelectShelf(rec.shelfIndex);
          return;
        }
        ensureFrontCover(rec);
        const origin =
          lookupBookRect(rec.diary.id) || {
            left: e.clientX - 24,
            top: e.clientY - 72,
            width: 48,
            height: 144,
          };
        propsRef.current.onSelectDiary(rec.diary, origin);
      }
    };

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setWebglFailed(true);
    };

    renderer.domElement.addEventListener("pointermove", onPointerMove);
    renderer.domElement.addEventListener("pointerleave", onPointerLeave);
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);

    const onResize = () => {
      if (!container) return;
      const w = Math.max(container.clientWidth, 300);
      const h = Math.max(container.clientHeight, 260);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);

      if (!camAnimRef.current.active) {
        const pose = cameraPoseForShelf(
          Math.min(propsRef.current.activeShelfIndex, shelves.length - 1),
          w / h,
          FOV,
        );
        camera.position.copy(pose.pos);
        currentLookAt.copy(pose.lookAt);
        camera.lookAt(currentLookAt);
      }
      wake();
    };
    const resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(container);

    // ----- Demand-Aware Render Loop -----
    let rafId: number | null = null;
    let lastNow = performance.now();
    let disposed = false;
    let curParallaxX = 0;
    let curParallaxY = 0;
    let curLightCenterX = bayCenterX(initShelf);

    const animate = (now: number) => {
      rafId = null;
      if (disposed) return;

      const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;
      let keepRunning = false;

      const activeIdx = Math.max(
        0,
        Math.min(propsRef.current.activeShelfIndex, shelves.length - 1),
      );

      // 1. Camera corridor walk
      const anim = camAnimRef.current;
      let baseCamPos: THREE.Vector3;
      let baseLook: THREE.Vector3;

      if (anim.active) {
        const rawT = Math.min(1, (now - anim.startTime) / anim.duration);
        const t = easeInOutCubic(rawT);
        const stepArc = Math.sin(rawT * Math.PI);
        const walkPullBack = Math.min(0.95, anim.travelDist * 0.14) * stepArc;
        const stepBob =
          anim.travelDist > 0.5
            ? Math.sin(rawT * Math.PI * 3) * 0.026 * stepArc
            : 0;

        baseCamPos = anim.fromPos.clone().lerp(anim.toPos, t);
        baseCamPos.z += walkPullBack;
        baseCamPos.y += stepBob;
        baseLook = anim.fromLook.clone().lerp(anim.toLook, t);

        if (rawT >= 1) {
          anim.active = false;
          baseCamPos.copy(anim.toPos);
          baseLook.copy(anim.toLook);
        } else {
          keepRunning = true;
        }
      } else {
        const settled = cameraPoseForShelf(activeIdx, camera.aspect, FOV);
        baseCamPos = settled.pos;
        baseLook = settled.lookAt;
      }

      const targetPX = propsRef.current.pullingDiaryId
        ? 0
        : pointerParallaxX * 0.14;
      const targetPY = propsRef.current.pullingDiaryId
        ? 0
        : -pointerParallaxY * 0.07;
      if (
        Math.abs(targetPX - curParallaxX) > 0.002 ||
        Math.abs(targetPY - curParallaxY) > 0.002
      ) {
        curParallaxX += (targetPX - curParallaxX) * Math.min(1, dt * 6);
        curParallaxY += (targetPY - curParallaxY) * Math.min(1, dt * 6);
        keepRunning = true;
      }

      camera.position.set(
        baseCamPos.x + curParallaxX,
        baseCamPos.y + curParallaxY,
        baseCamPos.z,
      );
      currentLookAt.copy(baseLook);
      camera.lookAt(currentLookAt);

      const targetLX = bayCenterX(activeIdx);
      if (Math.abs(targetLX - curLightCenterX) > 0.01) {
        curLightCenterX += (targetLX - curLightCenterX) * Math.min(1, dt * 7);
        placeShelfLights(curLightCenterX);
        keepRunning = true;
      }
      heroBookLight.position.set(
        camera.position.x + 0.38,
        camera.position.y + 0.45,
        camera.position.z - 0.55,
      );

      // 2. Per-Book Hover, Search Highlight & Realistic Physical 3D Pull-Out / Shelf Return
      const {
        hoveredDiaryId: curHover,
        highlightedDiaryIds: curMatches,
        pullingDiaryId: curPulling,
        returningDiaryId: curReturning,
        theme: curTheme,
      } = propsRef.current;

      const warmEmissiveHex = curTheme === "dark" ? 0x7a5628 : 0x614622;

      bookRecords.forEach((rec) => {
        const isPulling = rec.diary.id === curPulling;
        const isReturning = rec.diary.id === curReturning;
        const isMatch = curMatches.has(rec.diary.id);
        const isHover =
          rec.diary.id === curHover &&
          rec.shelfIndex === activeIdx &&
          !curPulling;

        if (isPulling || isReturning) {
          ensureFrontCover(rec);
        }

        const targetHover = isHover ? 1 : isMatch ? 0.68 : 0;
        const diffHover = targetHover - rec.hoverAmt;
        if (Math.abs(diffHover) > 0.004) {
          rec.hoverAmt += diffHover * Math.min(1, dt * 11);
          keepRunning = true;
        } else {
          rec.hoverAmt = targetHover;
        }

        const targetPull = isPulling ? 1 : 0;
        const pullSpeed = isPulling ? 5.6 : isReturning ? 4.8 : 7.5;
        const diffPull = targetPull - rec.pullAmt;
        if (Math.abs(diffPull) > 0.004) {
          rec.pullAmt += diffPull * Math.min(1, dt * pullSpeed);
          keepRunning = true;
        } else {
          rec.pullAmt = targetPull;
        }

        const p = easeOutCubic(rec.pullAmt);
        const hoverSlideZ = rec.hoverAmt * 0.13 * (1 - p);
        const hoverLiftY = rec.hoverAmt * 0.016 * (1 - p);

        if (p > 0.001) {
          const targetFrontX = camera.position.x;
          const targetFrontY = camera.position.y - 0.04;
          const targetFrontZ = Math.max(1.5, camera.position.z - 1.48);

          const clearArc = Math.sin(p * Math.PI) * 0.28;
          const curX =
            rec.restWorldPos.x + (targetFrontX - rec.restWorldPos.x) * p;
          const curY =
            rec.restWorldPos.y +
            hoverLiftY +
            (targetFrontY - rec.restWorldPos.y) * p +
            clearArc * 0.15;
          const curZ =
            rec.restWorldPos.z +
            hoverSlideZ +
            (targetFrontZ - rec.restWorldPos.z) * p +
            clearArc * 0.35;

          rec.group.position.set(curX, curY, curZ);
          const rotPhase = Math.max(0, Math.min(1, (p - 0.14) / 0.86));
          rec.group.rotation.y = -easeInOutCubic(rotPhase) * (Math.PI * 0.5);
          rec.group.rotation.x = Math.sin(p * Math.PI) * 0.08;
          rec.group.rotation.z = rec.restRotZ * (1 - p);
          const s = 1 + p * 0.34;
          rec.group.scale.set(s, s, s);
        } else {
          rec.group.position.set(
            rec.restWorldPos.x,
            rec.restWorldPos.y + hoverLiftY,
            rec.restWorldPos.z + hoverSlideZ,
          );
          rec.group.rotation.set(rec.hoverAmt * 0.055, 0, rec.restRotZ);
          rec.group.scale.set(1, 1, 1);
        }

        const targetEmissive = isPulling
          ? 0.12
          : isMatch
            ? curTheme === "dark"
              ? 0.3
              : 0.2
            : isHover
              ? 0.15
              : 0;

        if (Math.abs(rec.spineMat.emissiveIntensity - targetEmissive) > 0.005) {
          rec.spineMat.emissive.setHex(warmEmissiveHex);
          rec.frontCoverMat.emissive.setHex(warmEmissiveHex);
          rec.spineMat.emissiveIntensity +=
            (targetEmissive - rec.spineMat.emissiveIntensity) *
            Math.min(1, dt * 10);
          rec.frontCoverMat.emissiveIntensity =
            rec.spineMat.emissiveIntensity * 0.5;
          keepRunning = true;
        }
      });

      renderer.render(scene, camera);

      if (keepRunning && !propsRef.current.readerOpen) {
        rafId = requestAnimationFrame(animate);
      }
    };

    const wake = () => {
      if (disposed || rafId !== null) return;
      lastNow = performance.now();
      rafId = requestAnimationFrame(animate);
    };

    handleRef.current = { camera, moveCameraToShelf, updateTheme, wake };
    wake();

    return () => {
      disposed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      renderer.domElement.removeEventListener("pointerleave", onPointerLeave);
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      renderer.domElement.removeEventListener("webglcontextlost", onContextLost);
      handleRef.current = null;
      disposables.forEach((d) => {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      });
      renderer.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shelvesSignature]);

  const prevShelfRef = useRef(activeShelfIndex);
  useEffect(() => {
    if (!handleRef.current) {
      prevShelfRef.current = activeShelfIndex;
      return;
    }
    const isSame = prevShelfRef.current === activeShelfIndex;
    prevShelfRef.current = activeShelfIndex;
    handleRef.current.moveCameraToShelf(activeShelfIndex, isSame);
  }, [activeShelfIndex, shelvesSignature]);

  useEffect(() => {
    handleRef.current?.updateTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!readerOpen) {
      handleRef.current?.wake();
    }
  }, [
    hoveredDiaryId,
    highlightedDiaryIds,
    pullingDiaryId,
    returningDiaryId,
    readerOpen,
  ]);

  const activeShelf = shelves[activeShelfIndex] || null;

  if (webglFailed) {
    return (
      <FallbackBookcase
        shelf={activeShelf}
        perTier={perTier}
        highlightedDiaryIds={highlightedDiaryIds}
        hoveredDiaryId={hoveredDiaryId}
        onHoverDiary={onHoverDiary}
        onSelectDiary={onSelectDiary}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      className={styles.sceneViewport}
      data-testid="library-hall-scene"
      aria-label="3D図書館ビュー"
    />
  );
};

export default LibraryScene3D;
