// electron/helpers.js
// Shared pure utility helpers used across Electron Main Process and LAN HTTP Server.
import path from "node:path";

/**
 * Extracts referenced image, video, PDF, or asset URLs from module HTML.
 * Supports ietm:// scheme, standard media extensions, and /assets/ or /ak47/ paths.
 */
export function extractAssetUrls(html) {
  if (!html || typeof html !== "string") return [];
  const urls = new Set();
  const srcRegex = /(?:src|href)=["']([^"']+)["']/gi;
  let match;
  while ((match = srcRegex.exec(html)) !== null) {
    const u = match[1];
    if (
      u.startsWith("ietm://") ||
      /\.(png|jpe?g|gif|svg|webp|mp4|webm|pdf)(\?.*)?$/i.test(u) ||
      u.includes("/assets/") ||
      u.includes("/ak47/")
    ) {
      urls.add(u);
    }
  }
  const ietmRegex = /ietm:\/\/[^\s"'<>]+/gi;
  while ((match = ietmRegex.exec(html)) !== null) {
    urls.add(match[0]);
  }
  return Array.from(urls);
}

/**
 * Rewrites old asset URLs inside HTML to portable target URLs using a lookup map.
 */
export function rewriteAssetUrls(html, urlMap) {
  if (!html || typeof html !== "string" || !urlMap || typeof urlMap !== "object") {
    return html || "";
  }
  let updated = html;
  for (const oldUrl of Object.keys(urlMap)) {
    if (oldUrl) {
      updated = updated.replaceAll(oldUrl, urlMap[oldUrl]);
    }
  }
  return updated;
}

/**
 * Remaps cross-module references (#mod-id, data-module-id, jumpToModule)
 * when importing a manual into a database with newly assigned module IDs.
 */
export function remapModuleLinks(html, idMap) {
  if (!html || typeof html !== "string" || !idMap || typeof idMap !== "object") {
    return html || "";
  }
  let updated = html;
  for (const [oldId, newId] of Object.entries(idMap)) {
    updated = updated
      .replaceAll(`#mod-${oldId}`, `#mod-${newId}`)
      .replaceAll(`data-module-id="${oldId}"`, `data-module-id="${newId}"`)
      .replaceAll(`data-module-id=\\"${oldId}\\"`, `data-module-id=\\"${newId}\\"`)
      .replaceAll(`jumpToModule(${oldId})`, `jumpToModule(${newId})`);
  }
  return updated;
}

/**
 * Strips inline <script> blocks for XSS sanitization on annotations and replies.
 */
export function stripScriptTags(input) {
  if (input === null || input === undefined) return "";
  return String(input).replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "");
}

/**
 * Safely decodes and normalizes a URL pathname to defend against path traversal
 * and malformed URI sequences.
 */
export function sanitizeStaticPath(rawPathname) {
  let decoded = "/";
  try {
    decoded = decodeURIComponent(rawPathname || "/");
  } catch (e) {
    return "";
  }
  return path.normalize(decoded).replace(/^(\.\.[\/\\])+/, "");
}

/**
 * Builds a nested parent-child tree from flat module rows.
 * Nodes whose parent_id is null or missing from the set are placed at the root.
 */
export function buildModuleTree(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const map = {};
  const tree = [];
  for (const r of rows) {
    map[r.id] = { ...r, children: [] };
  }
  for (const r of rows) {
    if (r.parent_id && map[r.parent_id]) {
      map[r.parent_id].children.push(map[r.id]);
    } else {
      tree.push(map[r.id]);
    }
  }
  return tree;
}

/**
 * Role authorization helpers aligned with JSG 0852 Level-4 RBAC.
 */
export function isAdminRole(role) {
  return role === "admin" || role === "superadmin";
}

export function canAccessPrintRole(role) {
  return isAdminRole(role);
}

/**
 * Extracts a clean plain-text search snippet around the matched query term.
 */
export function extractSearchSnippet(contentHtml, query = "", maxLen = 160) {
  const cleanHtml = (contentHtml || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!cleanHtml) return "";
  if (!query || typeof query !== "string") {
    return cleanHtml.length > maxLen ? cleanHtml.slice(0, maxLen) + "..." : cleanHtml;
  }
  const idx = cleanHtml.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx <= 40) {
    return cleanHtml.length > maxLen ? cleanHtml.slice(0, maxLen) + "..." : cleanHtml;
  }
  const start = Math.max(0, idx - 40);
  const slice = cleanHtml.slice(start, start + maxLen);
  return (start > 0 ? "..." : "") + slice + (start + maxLen < cleanHtml.length ? "..." : "");
}

/**
 * Deletes a manual and all dependent records cleanly inside a transaction
 * while safely toggling foreign_keys off/on.
 */
export function deleteManualCascade(db, manualId) {
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const mods = db.prepare("SELECT id FROM modules WHERE manual_id = ?").all(manualId);
      const modIds = mods.map((m) => m.id);

      if (modIds.length > 0) {
        const placeholders = modIds.map(() => "?").join(",");
        db.prepare(`DELETE FROM parts WHERE module_id IN (${placeholders})`).run(...modIds);
        db.prepare(`DELETE FROM media WHERE module_id IN (${placeholders})`).run(...modIds);
        db.prepare(
          `DELETE FROM diagnostics WHERE module_id IN (${placeholders}) OR yes_module_id IN (${placeholders}) OR no_module_id IN (${placeholders})`
        ).run(...modIds, ...modIds, ...modIds);
        db.prepare(`DELETE FROM bookmarks WHERE module_id IN (${placeholders})`).run(...modIds);
        db.prepare(`DELETE FROM hotspots WHERE module_id IN (${placeholders}) OR target_module_id IN (${placeholders})`).run(
          ...modIds,
          ...modIds
        );
        db.prepare(`DELETE FROM module_parts WHERE module_id IN (${placeholders})`).run(...modIds);
        db.prepare(`DELETE FROM manual_assets WHERE module_id IN (${placeholders})`).run(...modIds);
        db.prepare(`DELETE FROM search_suggestions WHERE target_module_id IN (${placeholders})`).run(...modIds);
        db.prepare(
          `DELETE FROM annotation_replies WHERE annotation_id IN (SELECT id FROM annotations WHERE module_id IN (${placeholders}))`
        ).run(...modIds);
        db.prepare(`DELETE FROM annotations WHERE module_id IN (${placeholders})`).run(...modIds);
        db.prepare(`DELETE FROM modules WHERE id IN (${placeholders})`).run(...modIds);
      }

      db.prepare("DELETE FROM glossary WHERE manual_id = ?").run(manualId);
      db.prepare("DELETE FROM revisions WHERE manual_id = ?").run(manualId);
      db.prepare("DELETE FROM manual_assets WHERE manual_id = ?").run(manualId);
      db.prepare("DELETE FROM modules WHERE manual_id = ?").run(manualId);
      db.prepare("DELETE FROM manuals WHERE id = ?").run(manualId);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

/**
 * Recursively deletes a module, its descendants, and all dependent records cleanly.
 */
export function deleteModuleCascade(db, moduleId) {
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const getDescendants = (parentId) => {
        const children = db.prepare("SELECT id FROM modules WHERE parent_id = ?").all(parentId);
        let all = children.map((c) => c.id);
        for (const child of children) {
          all = all.concat(getDescendants(child.id));
        }
        return all;
      };
      const allIds = [moduleId, ...getDescendants(moduleId)];
      const placeholders = allIds.map(() => "?").join(",");

      db.prepare(`DELETE FROM parts WHERE module_id IN (${placeholders})`).run(...allIds);
      db.prepare(`DELETE FROM media WHERE module_id IN (${placeholders})`).run(...allIds);
      db.prepare(
        `DELETE FROM diagnostics WHERE module_id IN (${placeholders}) OR yes_module_id IN (${placeholders}) OR no_module_id IN (${placeholders})`
      ).run(...allIds, ...allIds, ...allIds);
      db.prepare(`DELETE FROM bookmarks WHERE module_id IN (${placeholders})`).run(...allIds);
      db.prepare(`DELETE FROM hotspots WHERE module_id IN (${placeholders}) OR target_module_id IN (${placeholders})`).run(
        ...allIds,
        ...allIds
      );
      db.prepare(`DELETE FROM module_parts WHERE module_id IN (${placeholders})`).run(...allIds);
      db.prepare(`DELETE FROM manual_assets WHERE module_id IN (${placeholders})`).run(...allIds);
      db.prepare(`DELETE FROM search_suggestions WHERE target_module_id IN (${placeholders})`).run(...allIds);
      db.prepare(
        `DELETE FROM annotation_replies WHERE annotation_id IN (SELECT id FROM annotations WHERE module_id IN (${placeholders}))`
      ).run(...allIds);
      db.prepare(`DELETE FROM annotations WHERE module_id IN (${placeholders})`).run(...allIds);
      db.prepare(`DELETE FROM modules WHERE id IN (${placeholders})`).run(...allIds);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
