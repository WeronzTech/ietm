// Pure formatting and color helpers used by the IETM Editor & Viewer

/**
 * Extracts persisted editor background hex color comment from module HTML.
 */
export function extractMetaBg(html) {
  if (!html || typeof html !== "string") return null;
  const m = html.match(/<!-- ietm-page-bg:\s*(#[A-Fa-f0-9]{3,8}) -->/);
  return m ? m[1] : null;
}

/**
 * Removes embedded background metadata comment from module HTML.
 */
export function stripMetaBg(html) {
  if (!html || typeof html !== "string") return "";
  return html.replace(/<!-- ietm-page-bg:\s*#[A-Fa-f0-9]{3,8}\s*-->\n?/g, "");
}

/**
 * Ensures module HTML carries the specified background metadata comment.
 */
export function ensureMetaBg(html, bg) {
  if (!html && !bg) return html || "";
  const clean = stripMetaBg(html || "");
  if (bg) {
    return `<!-- ietm-page-bg: ${bg} -->\n` + clean;
  }
  return clean;
}

/**
 * Computes relative luminance from #RGB or #RRGGBB hex color for automatic text contrast.
 */
export function isLightColor(hex) {
  if (!hex || typeof hex !== "string") return false;
  const cleanHex = hex.replace("#", "");
  if (cleanHex.length === 3) {
    const r = parseInt(cleanHex[0] + cleanHex[0], 16);
    const g = parseInt(cleanHex[1] + cleanHex[1], 16);
    const b = parseInt(cleanHex[2] + cleanHex[2], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
    return (r * 299 + g * 587 + b * 114) / 1000 > 155;
  }
  if (cleanHex.length >= 6) {
    const r = parseInt(cleanHex.slice(0, 2), 16);
    const g = parseInt(cleanHex.slice(2, 4), 16);
    const b = parseInt(cleanHex.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
    return (r * 299 + g * 587 + b * 114) / 1000 > 155;
  }
  return false;
}
