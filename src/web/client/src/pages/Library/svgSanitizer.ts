// Strict client-side SVG allowlist sanitizer (defense-in-depth alongside server sanitizer)
// Supports high-precision vector art: gradients, filters, patterns, masks, typography, and safe SMIL animations.

const ALLOWED_TAGS = new Set([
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
  "linearGradient",
  "radialGradient",
  "stop",
  "pattern",
  "clipPath",
  "mask",
  "filter",
  "feGaussianBlur",
  "feDropShadow",
  "feOffset",
  "feFlood",
  "feComposite",
  "feBlend",
  "feMerge",
  "feMergeNode",
  "feColorMatrix",
  "animate",
  "animateTransform",
  "text",
  "tspan",
  "title",
]);

const ALLOWED_TAGS_LOWER = new Map<string, string>(
  Array.from(ALLOWED_TAGS).map((t) => [t.toLowerCase(), t]),
);

const ALLOWED_ATTRS = new Set([
  "viewBox",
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
  "gradientUnits",
  "gradientTransform",
  "patternUnits",
  "patternTransform",
  "fx",
  "fy",
  "clip-path",
  "mask",
  "filter",
  "stdDeviation",
  "flood-color",
  "flood-opacity",
  "in",
  "in2",
  "operator",
  "mode",
  "result",
  "values",
  "type",
  "text-anchor",
  "dominant-baseline",
  "font-family",
  "font-size",
  "font-weight",
  "letter-spacing",
  "word-spacing",
  "paint-order",
  "writing-mode",
  "dx",
  "dy",
  "preserveAspectRatio",
  // Safe SMIL declarative animation attributes
  "attributeName",
  "from",
  "to",
  "dur",
  "begin",
  "repeatCount",
  "calcMode",
  "keyTimes",
  "keySplines",
  "additive",
]);

const ALLOWED_ATTRS_LOWER = new Map<string, string>(
  Array.from(ALLOWED_ATTRS).map((a) => [a.toLowerCase(), a]),
);

const SAFE_CLASS_RE =
  /^(svg-hero|svg-accent|svg-bg|svg-pulse|svg-float|svg-spin|svg-pop|anim-float|anim-pop|anim-slide-l|anim-slide-r|anim-slide-u|anim-pulse|anim-spin|anim-shake|anim-bounce|anim-flicker|anim-sway|anim-zoom-slow|anim-beat)$/;

const SAFE_ANIM_ATTR_RE = /^(opacity|transform|x|y|cx|cy|r|rx|ry|width|height|stroke-dashoffset|stroke-opacity|fill-opacity|stdDeviation)$/i;

function isSafeAttrVal(attr: string, val: string, idPrefix: string): string | null {
  const cleaned = val.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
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

  if (attr === "attributeName") {
    return SAFE_ANIM_ATTR_RE.test(cleaned) ? cleaned : null;
  }

  if (attr === "id") {
    const safe = cleaned.replace(/[^a-zA-Z0-9_-]/g, "");
    return safe ? `${idPrefix}_${safe}` : null;
  }

  if (attr === "class") {
    const kept = cleaned.split(/\s+/).filter((c) => SAFE_CLASS_RE.test(c));
    return kept.length ? kept.join(" ") : null;
  }

  if (lower.includes("url(")) {
    const rewritten = cleaned.replace(
      /url\(\s*['"]?#([a-zA-Z0-9_-]+)['"]?\s*\)/gi,
      (_m, ref) => `url(#${idPrefix}_${ref})`,
    );
    if (/url\(\s*(?!#)/i.test(rewritten)) return null;
    return rewritten;
  }

  return cleaned;
}

export function sanitizeClientSvg(rawSvg: string, idPrefix: string): string {
  if (!rawSvg || typeof rawSvg !== "string") return "";
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawSvg, "image/svg+xml");
    const root = doc.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) {
      return "";
    }

    const SVG_NS = "http://www.w3.org/2000/svg";
    const cleanDoc = document.implementation.createDocument(SVG_NS, "svg", null);
    const outRoot = cleanDoc.documentElement;
    outRoot.setAttribute("xmlns", SVG_NS);
    const srcVb = (root.getAttribute("viewBox") || "").trim();
    const isTall = /^0\s+0\s+360\s+640$/.test(srcVb);
    const cleanVb = isTall ? "0 0 360 640" : "0 0 360 360";
    outRoot.setAttribute("viewBox", cleanVb);
    outRoot.setAttribute("preserveAspectRatio", isTall ? "xMidYMid slice" : "xMidYMid meet");

    const walk = (srcNode: Element, dstParent: Element) => {
      for (const child of Array.from(srcNode.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          const parentTag = dstParent.tagName.toLowerCase();
          if (parentTag === "text" || parentTag === "tspan" || parentTag === "title") {
            const txt = (child.textContent || "").slice(0, 80);
            if (txt) dstParent.appendChild(cleanDoc.createTextNode(txt));
          }
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const el = child as Element;
        const canonicalTag = ALLOWED_TAGS_LOWER.get(el.tagName.toLowerCase());
        if (!canonicalTag || canonicalTag === "svg") continue;

        if (canonicalTag === "rect") {
          const w = parseFloat(el.getAttribute("width") || "0");
          const h = parseFloat(el.getAttribute("height") || "0");
          const rx = parseFloat(el.getAttribute("rx") || "0");
          const fill = (el.getAttribute("fill") || "").toLowerCase();
          if (!isTall && w >= 310 && h >= 310 && rx < 28 && fill !== "none") {
            continue;
          }
        }
        const cleanEl = cleanDoc.createElementNS(SVG_NS, canonicalTag);
        for (const attr of Array.from(el.attributes)) {
          const lowerName = attr.name.toLowerCase();
          if (lowerName.startsWith("on") || lowerName === "href" || lowerName === "xlink:href" || lowerName === "style") {
            continue;
          }
          const canonicalAttr = ALLOWED_ATTRS_LOWER.get(lowerName);
          if (!canonicalAttr) continue;
          const safeVal = isSafeAttrVal(canonicalAttr, attr.value, idPrefix);
          if (safeVal !== null) {
            cleanEl.setAttribute(canonicalAttr, safeVal);
          }
        }
        dstParent.appendChild(cleanEl);
        walk(el, cleanEl);
      }
    };

    walk(root, outRoot);
    return new XMLSerializer().serializeToString(outRoot);
  } catch {
    return "";
  }
}
