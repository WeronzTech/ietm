import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";

import { encryptData, decryptData } from "../electron/crypto.js";
import {
  extractAssetUrls,
  rewriteAssetUrls,
  remapModuleLinks,
  stripScriptTags,
  sanitizeStaticPath,
  buildModuleTree,
  isAdminRole,
  canAccessPrintRole,
  extractSearchSnippet,
  deleteManualCascade,
  deleteModuleCascade,
} from "../electron/helpers.js";
import {
  extractMetaBg,
  stripMetaBg,
  ensureMetaBg,
  isLightColor,
} from "../src/utils/editorHelpers.js";

const tmpFiles = [];
function makeTmpFile(name) {
  const filePath = path.join(os.tmpdir(), `ietm_unit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${name}`);
  tmpFiles.push(filePath);
  return filePath;
}

after(() => {
  for (const f of tmpFiles) {
    try { fs.rmSync(f, { force: true }); } catch (e) {}
  }
});

describe("Unit Tests: Cryptographic Package Security (electron/crypto.js)", () => {
  it("encrypts and decrypts structured IETM payload with AES-256-GCM", () => {
    const outFile = makeTmpFile("pkg.ietm");
    const payload = {
      type: "IETM_SECURE_PKG",
      manual: { id: 1, title: "G-72 SMG Manual", security_classification: "RESTRICTED" },
      modules: [{ id: 10, title: "Safety", content_html: "<p>Verify chamber clear.</p>" }],
      assets: [{ fileName: "fig1.png", data: Buffer.from("PNG_MOCK_BYTES").toString("base64") }],
    };

    encryptData(payload, "DefencePass#2026!", outFile);
    assert.ok(fs.existsSync(outFile), "Encrypted output file created");

    const rawBytes = fs.readFileSync(outFile);
    assert.ok(!rawBytes.toString("utf8").includes("G-72 SMG Manual"), "Ciphertext must not leak plaintext strings");
    assert.ok(rawBytes.length > 96, "Payload must contain 64B salt + 16B IV + 16B GCM auth tag + ciphertext");

    const decrypted = decryptData(outFile, "DefencePass#2026!");
    assert.deepEqual(decrypted, payload, "Decrypted payload must match original bit-for-bit");
  });

  it("uses unique random salt and IV for identical plaintext and passkey", () => {
    const fileA = makeTmpFile("a.ietm");
    const fileB = makeTmpFile("b.ietm");
    const payload = { hello: "world" };

    encryptData(payload, "SameKey123", fileA);
    encryptData(payload, "SameKey123", fileB);

    const bufA = fs.readFileSync(fileA);
    const bufB = fs.readFileSync(fileB);
    assert.ok(!bufA.equals(bufB), "Ciphertext bytes should differ due to randomized salt & IV");
  });

  it("rejects wrong passkey during AES-256-GCM authentication", () => {
    const outFile = makeTmpFile("wrongkey.ietm");
    encryptData({ secret: true }, "CorrectKey!1", outFile);

    assert.throws(() => {
      decryptData(outFile, "WrongKey!1");
    }, /Unsupported state or unable to authenticate data/i);
  });

  it("detects ciphertext tampering via GCM auth tag", () => {
    const outFile = makeTmpFile("tampered.ietm");
    encryptData({ integrity: "strict" }, "IntegrityKey!1", outFile);

    const buf = fs.readFileSync(outFile);
    buf[buf.length - 1] ^= 0xff; // Flip last byte of ciphertext
    fs.writeFileSync(outFile, buf);

    assert.throws(() => {
      decryptData(outFile, "IntegrityKey!1");
    }, /Unsupported state or unable to authenticate data/i);
  });
});

describe("Unit Tests: Asset Extraction & URL Rewriting (electron/helpers.js)", () => {
  it("extracts image, video, pdf, and ietm:// URLs cleanly without duplicates", () => {
    const html = `
      <p><img src="/assets/g72/receiver.png" /></p>
      <p><img src="/assets/g72/receiver.png" /></p>
      <p><img src="ietm://asset/barrel%20diagram.svg?v=2" /></p>
      <p><video src="/ak47/strip.mp4"></video></p>
      <p><a href="/docs/ecn-04.pdf">ECN Notice</a></p>
      <p><a href="#mod-12">Internal anchor ignored</a></p>
    `;

    const urls = extractAssetUrls(html);
    assert.deepEqual(urls.sort(), [
      "/ak47/strip.mp4",
      "/assets/g72/receiver.png",
      "/docs/ecn-04.pdf",
      "ietm://asset/barrel%20diagram.svg?v=2",
    ].sort());
  });

  it("handles null, undefined, or empty HTML gracefully", () => {
    assert.deepEqual(extractAssetUrls(null), []);
    assert.deepEqual(extractAssetUrls(undefined), []);
    assert.deepEqual(extractAssetUrls(""), []);
  });

  it("rewrites old asset URLs to portable ietm://asset/ scheme", () => {
    const html = `<img src="/assets/saber/bolt.jpg"><img src="C:\\old\\bolt.jpg">`;
    const rewritten = rewriteAssetUrls(html, {
      "/assets/saber/bolt.jpg": "ietm://asset/saber_bolt.jpg",
      "C:\\old\\bolt.jpg": "ietm://asset/saber_bolt.jpg",
    });

    assert.equal(
      rewritten,
      `<img src="ietm://asset/saber_bolt.jpg"><img src="ietm://asset/saber_bolt.jpg">`
    );
  });

  it("remaps cross-module hyperlinks and jump calls to imported module IDs", () => {
    const html = `
      <a href="#mod-10" data-module-id="10">Go to Safety</a>
      <button onclick="jumpToModule(15)">Check Bolt</button>
    `;
    const remapped = remapModuleLinks(html, { 10: 201, 15: 202 });
    assert.ok(remapped.includes(`href="#mod-201"`));
    assert.ok(remapped.includes(`data-module-id="201"`));
    assert.ok(remapped.includes(`jumpToModule(202)`));
  });
});

describe("Unit Tests: Security Sanitization, RBAC, Tree & Search Helpers", () => {
  it("strips script injection tags while keeping safe formatting markup", () => {
    const dirty = `Torque <b>45 Nm</b><script>alert('xss')</script> verified.`;
    const clean = stripScriptTags(dirty);
    assert.equal(clean, `Torque <b>45 Nm</b> verified.`);
  });

  it("neutralizes path traversal sequences and malformed percent-encodings", () => {
    const traversal = sanitizeStaticPath("/..%2f..%2f..%2fwindows%2fsystem32%2fcmd.exe");
    assert.ok(!traversal.startsWith(".."), `Sanitized path must not traverse upward: ${traversal}`);

    const malformed = sanitizeStaticPath("/%E0%A4%A");
    assert.equal(malformed, "", "Malformed URI sequence should return empty safe string without throwing");
  });

  it("builds multi-level hierarchical module trees accurately", () => {
    const flatRows = [
      { id: 1, parent_id: null, title: "Ch 1" },
      { id: 2, parent_id: 1, title: "1.1 Subtopic" },
      { id: 3, parent_id: 2, title: "1.1.1 Detail" },
      { id: 4, parent_id: 999, title: "Orphan Root Fallback" },
    ];
    const tree = buildModuleTree(flatRows);
    assert.equal(tree.length, 2);
    assert.equal(tree[0].title, "Ch 1");
    assert.equal(tree[0].children[0].title, "1.1 Subtopic");
    assert.equal(tree[0].children[0].children[0].title, "1.1.1 Detail");
    assert.equal(tree[1].title, "Orphan Root Fallback");
  });

  it("enforces JSG 0852 admin & print RBAC predicates", () => {
    assert.equal(isAdminRole("superadmin"), true);
    assert.equal(isAdminRole("admin"), true);
    assert.equal(isAdminRole("maintainer"), false);
    assert.equal(isAdminRole("operator"), false);
    assert.equal(canAccessPrintRole("admin"), true);
    assert.equal(canAccessPrintRole("operator"), false);
    assert.equal(canAccessPrintRole(null), false);
  });

  it("extracts plain-text search snippets centered around match without HTML tags", () => {
    const html = `<div><h2>Inspection</h2><p>${"A".repeat(80)} Verify firing pin protrusion is within tolerance. ${"B".repeat(80)}</p></div>`;
    const snippet = extractSearchSnippet(html, "firing pin", 80);
    assert.ok(!snippet.includes("<p>") && !snippet.includes("<h2>"), "Snippet must not contain HTML tags");
    assert.ok(snippet.includes("firing pin"), "Snippet must contain search match");
  });
});

describe("Unit Tests: Frontend Editor Formatting & Color Helpers (src/utils/editorHelpers.js)", () => {
  it("extracts, updates, and strips background metadata comments without duplicating them", () => {
    const raw = "<p>Barrel Torque Specs</p>";
    const withWhite = ensureMetaBg(raw, "#FFFFFF");
    assert.equal(extractMetaBg(withWhite), "#FFFFFF");

    const updated = ensureMetaBg(withWhite, "#0B0E11");
    assert.equal(extractMetaBg(updated), "#0B0E11");
    assert.equal((updated.match(/ietm-page-bg/g) || []).length, 1);

    assert.equal(stripMetaBg(updated), raw);
    assert.equal(extractMetaBg(raw), null);
  });

  it("computes light vs dark contrast classification for 3-digit, 6-digit, and invalid hex codes", () => {
    assert.equal(isLightColor("#FFFFFF"), true);
    assert.equal(isLightColor("#fff"), true);
    assert.equal(isLightColor("#F8FAFC"), true);
    assert.equal(isLightColor("#090D16"), false);
    assert.equal(isLightColor("#000"), false);
    assert.equal(isLightColor("invalid"), false);
    assert.equal(isLightColor(null), false);
  });
});

describe("Unit Tests: Universal API Client Bridge (src/api.js)", () => {
  it("persists session tokens, injects auth headers, and normalizes HTTP errors", async () => {
    const memStore = new Map();
    globalThis.localStorage = {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => memStore.set(k, String(v)),
      removeItem: (k) => memStore.delete(k),
    };

    const recordedCalls = [];
    globalThis.fetch = async (url, opts) => {
      recordedCalls.push({ url, opts });
      if (url === "/api/auth/login") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, sessionToken: "TOK-UNIT-123", user: { id: 1, role: "admin" } }),
        };
      }
      if (url === "/api/auth/users") {
        return {
          ok: false,
          status: 403,
          statusText: "Forbidden",
          json: async () => ({ message: "Forbidden: Admin role required." }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const apiMod = await import("../src/api.js");
    const client = apiMod.default;

    const loginRes = await client.login({ username: "admin1", password: "pw" });
    assert.equal(loginRes.sessionToken, "TOK-UNIT-123");
    assert.equal(apiMod.getApiSessionToken(), "TOK-UNIT-123");
    assert.equal(memStore.get("ietm_session_token"), "TOK-UNIT-123");

    const forbidden = await client.getUsers();
    assert.equal(forbidden.success, false);
    assert.equal(forbidden.status, 403);
    assert.equal(recordedCalls[1].opts.headers["Authorization"], "Bearer TOK-UNIT-123");
    assert.equal(recordedCalls[1].opts.headers["X-Session-Token"], "TOK-UNIT-123");

    apiMod.setApiSessionToken(null);
    assert.equal(apiMod.getApiSessionToken(), null);
    assert.equal(memStore.has("ietm_session_token"), false);
  });
});

describe("Unit Tests: Recursive Module & Manual Cascade Helpers (electron/helpers.js)", () => {
  it("recursively deletes module subtree and orphaned child tables cleanly", () => {
    const memDb = new Database(":memory:");
    memDb.exec(`
      CREATE TABLE manuals (id INTEGER PRIMARY KEY, title TEXT);
      CREATE TABLE modules (id INTEGER PRIMARY KEY, manual_id INTEGER, parent_id INTEGER, title TEXT);
      CREATE TABLE parts (id INTEGER PRIMARY KEY, module_id INTEGER);
      CREATE TABLE media (id INTEGER PRIMARY KEY, module_id INTEGER);
      CREATE TABLE diagnostics (id INTEGER PRIMARY KEY, module_id INTEGER, yes_module_id INTEGER, no_module_id INTEGER);
      CREATE TABLE bookmarks (id INTEGER PRIMARY KEY, module_id INTEGER);
      CREATE TABLE hotspots (id INTEGER PRIMARY KEY, module_id INTEGER, target_module_id INTEGER);
      CREATE TABLE module_parts (id INTEGER PRIMARY KEY, module_id INTEGER);
      CREATE TABLE manual_assets (id INTEGER PRIMARY KEY, manual_id INTEGER, module_id INTEGER);
      CREATE TABLE search_suggestions (id INTEGER PRIMARY KEY, target_module_id INTEGER);
      CREATE TABLE annotations (id INTEGER PRIMARY KEY, module_id INTEGER);
      CREATE TABLE annotation_replies (id INTEGER PRIMARY KEY, annotation_id INTEGER);
      CREATE TABLE glossary (id INTEGER PRIMARY KEY, manual_id INTEGER);
      CREATE TABLE revisions (id INTEGER PRIMARY KEY, manual_id INTEGER);
    `);

    memDb.prepare("INSERT INTO manuals (id, title) VALUES (1, 'M1')").run();
    memDb.prepare("INSERT INTO modules (id, manual_id, parent_id, title) VALUES (10, 1, NULL, 'Root')").run();
    memDb.prepare("INSERT INTO modules (id, manual_id, parent_id, title) VALUES (11, 1, 10, 'Child')").run();
    memDb.prepare("INSERT INTO modules (id, manual_id, parent_id, title) VALUES (12, 1, 11, 'Grandchild')").run();
    memDb.prepare("INSERT INTO modules (id, manual_id, parent_id, title) VALUES (20, 1, NULL, 'Sibling')").run();
    memDb.prepare("INSERT INTO annotations (id, module_id) VALUES (5, 12)").run();
    memDb.prepare("INSERT INTO annotation_replies (id, annotation_id) VALUES (9, 5)").run();
    memDb.prepare("INSERT INTO hotspots (id, module_id, target_module_id) VALUES (3, 10, 12)").run();
    memDb.prepare("INSERT INTO revisions (id, manual_id) VALUES (7, 1)").run();

    deleteModuleCascade(memDb, 10);
    const remainingMods = memDb.prepare("SELECT id FROM modules").all().map((r) => r.id);
    assert.deepEqual(remainingMods, [20], "Root, child, and grandchild must be deleted while preserving sibling");
    assert.equal(memDb.prepare("SELECT count(*) as c FROM annotation_replies").get().c, 0);
    assert.equal(memDb.prepare("SELECT count(*) as c FROM hotspots").get().c, 0);

    deleteManualCascade(memDb, 1);
    assert.equal(memDb.prepare("SELECT count(*) as c FROM manuals").get().c, 0);
    assert.equal(memDb.prepare("SELECT count(*) as c FROM modules").get().c, 0);
    assert.equal(memDb.prepare("SELECT count(*) as c FROM revisions").get().c, 0);
    memDb.close();
  });
});
