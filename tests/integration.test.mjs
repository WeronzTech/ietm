import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import bcrypt from "bcryptjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ietm_integration_"));
const testDbPath = path.join(tmpDir, "ietm_integration.db");
const provisionPath = path.join(tmpDir, "client-provision.json");

process.env.IETM_DB_PATH = testDbPath;
process.env.IETM_PROVISION_PATH = provisionPath;

fs.writeFileSync(
  provisionPath,
  JSON.stringify(
    {
      company: "TEST-BRIGADE-09",
      users: [
        {
          username: "brigade_op",
          password: "InitialOpPassword#1",
          role: "operator",
          access_level: 1,
          unit_code: "BRIGADE-09",
        },
        {
          username: "brigade_adm",
          password: "InitialAdmPassword#1",
          role: "admin",
          access_level: 3,
          unit_code: "BRIGADE-09",
        },
      ],
    },
    null,
    2
  ),
  "utf8"
);

const { db, initDb } = await import("../electron/database.js");
const { createIetmServer } = await import("../electron/server.js");
const { encryptData, decryptData } = await import("../electron/crypto.js");
const { rewriteAssetUrls, remapModuleLinks } = await import("../electron/helpers.js");

let server;
let port;
const publicTmpDir = path.join(tmpDir, "public_static");
fs.mkdirSync(publicTmpDir, { recursive: true });
const videoPayload = Buffer.alloc(16 * 1024, 0x41);
for (let i = 0; i < videoPayload.length; i++) videoPayload[i] = i % 256;
fs.writeFileSync(path.join(publicTmpDir, "sample-video.mp4"), videoPayload);
fs.writeFileSync(path.join(publicTmpDir, "diagram.svg"), `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="5"/></svg>`);

function request(method, reqPath, body = null, token = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...extraHeaders };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const raw = buf.toString("utf8");
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch (e) {}
          resolve({ status: res.statusCode, headers: res.headers, body: json, raw, buf });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

before(async () => {
  initDb();
  server = createIetmServer(0, { publicPath: publicTmpDir });
  await new Promise((resolve) => {
    if (server.listening) return resolve();
    server.once("listening", resolve);
  });
  port = server.address().port;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    db.close();
  } catch (e) {}
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (e) {}
});

describe("Integration Tests: SQLCipher DB, Provisioning & Client Persistence", () => {
  it("encrypts database on disk with SQLCipher (not readable as plaintext SQLite)", () => {
    const header = fs.readFileSync(testDbPath).subarray(0, 16).toString("utf8");
    assert.ok(!header.startsWith("SQLite format 3"), "Database file must be encrypted by SQLCipher");
    const journalMode = db.pragma("journal_mode", { simple: true });
    assert.equal(String(journalMode).toLowerCase(), "wal", "WAL mode should be active");
  });

  it("initializes clean database with 0 default manuals and hashed system users", () => {
    const manualCount = db.prepare("SELECT count(*) as c FROM manuals").get().c;
    assert.equal(manualCount, 0, "Clean database should ship with 0 default manuals");

    const users = db.prepare("SELECT username, password, role FROM users").all();
    const roles = new Set(users.map((u) => u.role));
    assert.ok(roles.has("superadmin") && roles.has("admin") && roles.has("maintainer") && roles.has("operator"));
    for (const u of users) {
      assert.ok(u.password.startsWith("$2"), `Password for ${u.username} must be bcrypt hashed`);
    }
  });

  it("provisions client users from client-provision.json and preserves customer password updates", async () => {
    const loginRes = await request("POST", "/api/auth/login", {
      username: "brigade_op",
      password: "InitialOpPassword#1",
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.user.unit_code, "BRIGADE-09");
    const token = loginRes.body.sessionToken;

    // Customer changes their password
    const badChange = await request(
      "POST",
      "/api/auth/change-password",
      { oldPassword: "WrongOldPassword", newPassword: "CustomerNewPass#99" },
      token
    );
    assert.equal(badChange.status, 400);

    const okChange = await request(
      "POST",
      "/api/auth/change-password",
      { oldPassword: "InitialOpPassword#1", newPassword: "CustomerNewPass#99" },
      token
    );
    assert.equal(okChange.status, 200);
    assert.equal(okChange.body.success, true);

    // Simulate app restart (re-run initDb with client-provision.json still present)
    initDb();

    // New password must remain valid (not overwritten by provisioning file)
    const reloginNew = await request("POST", "/api/auth/login", {
      username: "brigade_op",
      password: "CustomerNewPass#99",
    });
    assert.equal(reloginNew.status, 200);
    assert.equal(reloginNew.body.success, true);

    const reloginOld = await request("POST", "/api/auth/login", {
      username: "brigade_op",
      password: "InitialOpPassword#1",
    });
    assert.equal(reloginOld.status, 401);
  });
});

describe("Integration Tests: Authentication, Lockout & Concurrent Session Enforcement", () => {
  it("enforces single active session per user and detects concurrent logins", async () => {
    const login1 = await request("POST", "/api/auth/login", {
      username: "operator1",
      password: "operator123",
    });
    assert.equal(login1.status, 200);
    const token1 = login1.body.sessionToken;

    const pingValid = await request("POST", "/api/auth/session-ping", { sessionToken: token1 }, token1);
    assert.equal(pingValid.status, 200);
    assert.equal(pingValid.body.valid, true);

    // Second login invalidates first session
    const login2 = await request("POST", "/api/auth/login", {
      username: "operator1",
      password: "operator123",
    });
    assert.equal(login2.status, 200);
    const token2 = login2.body.sessionToken;
    assert.notEqual(token1, token2);

    const oldPing = await request("POST", "/api/auth/session-ping", { sessionToken: token1 }, token2);
    assert.equal(oldPing.status, 200);
    assert.equal(oldPing.body.valid, false);
    assert.equal(oldPing.body.reason, "CONCURRENT_LOGIN_DETECTED");
  });

  it("enforces 5-attempt brute-force lockout and allows admin unlock", async () => {
    const adm = await request("POST", "/api/auth/login", {
      username: "admin1",
      password: "admin123",
    });
    const admToken = adm.body.sessionToken;

    await request(
      "POST",
      "/api/auth/create-user",
      { username: "lock_target", password: "LockPass!1", role: "operator", accessLevel: 1 },
      admToken
    );

    for (let i = 1; i <= 4; i++) {
      const fail = await request("POST", "/api/auth/login", {
        username: "lock_target",
        password: "wrong",
      });
      assert.equal(fail.status, 401, `Attempt ${i} should return 401`);
    }

    const fifth = await request("POST", "/api/auth/login", {
      username: "lock_target",
      password: "wrong",
    });
    assert.equal(fifth.status, 423, "5th failed attempt must lock account (HTTP 423)");

    // Even valid password fails while locked
    const duringLock = await request("POST", "/api/auth/login", {
      username: "lock_target",
      password: "LockPass!1",
    });
    assert.equal(duringLock.status, 423);

    // Admin unlocks user
    const targetRow = db.prepare("SELECT id FROM users WHERE username = 'lock_target'").get();
    const unlockRes = await request("POST", `/api/auth/users/unlock/${targetRow.id}`, {}, admToken);
    assert.equal(unlockRes.status, 200);

    const afterUnlock = await request("POST", "/api/auth/login", {
      username: "lock_target",
      password: "LockPass!1",
    });
    assert.equal(afterUnlock.status, 200);
  });

  it("supports security question setup and password recovery flow", async () => {
    const op = await request("POST", "/api/auth/login", {
      username: "maintainer1",
      password: "maint123",
    });
    const opToken = op.body.sessionToken;

    const setQ = await request(
      "POST",
      "/api/auth/security-question",
      { question: "Station Callsign?", answer: "FALCON-7" },
      opToken
    );
    assert.equal(setQ.status, 200);

    const getQ = await request("GET", "/api/auth/security-question/maintainer1");
    assert.equal(getQ.status, 200);
    assert.equal(getQ.body.question, "Station Callsign?");

    const badRecover = await request("POST", "/api/auth/verify-security-question", {
      username: "maintainer1",
      answer: "WRONG",
      newPassword: "NewMaint#1",
    });
    assert.equal(badRecover.status, 400);

    const goodRecover = await request("POST", "/api/auth/verify-security-question", {
      username: "maintainer1",
      answer: "falcon-7",
      newPassword: "NewMaint#1",
    });
    assert.equal(goodRecover.status, 200);

    const loginNew = await request("POST", "/api/auth/login", {
      username: "maintainer1",
      password: "NewMaint#1",
    });
    assert.equal(loginNew.status, 200);
  });
});

describe("Integration Tests: RBAC & Strict Operator Manual Silo Isolation", () => {
  it("isolates operator manuals strictly to owner_id and blocks admin routes for non-admins", async () => {
    const admLogin = await request("POST", "/api/auth/login", {
      username: "admin1",
      password: "admin123",
    });
    const admToken = admLogin.body.sessionToken;

    await request(
      "POST",
      "/api/auth/create-user",
      { username: "op_alpha", password: "Alpha#123", role: "operator", accessLevel: 1 },
      admToken
    );
    await request(
      "POST",
      "/api/auth/create-user",
      { username: "op_beta", password: "Beta#123", role: "operator", accessLevel: 1 },
      admToken
    );

    const alphaUser = db.prepare("SELECT id FROM users WHERE username = 'op_alpha'").get();
    const betaUser = db.prepare("SELECT id FROM users WHERE username = 'op_beta'").get();
    const adminUser = db.prepare("SELECT id FROM users WHERE username = 'admin1'").get();

    // Seed manuals for different owners (including SECRET manual owned by alpha to ensure clearance gating)
    const insertManual = db.prepare(
      "INSERT INTO manuals (owner_id, title, version, weapon_system_id, security_classification) VALUES (?, ?, '1.0', ?, ?)"
    );
    const mAlphaPublic = insertManual.run(alphaUser.id, "Alpha Field Manual", "SYS-A", "UNCLASSIFIED").lastInsertRowid;
    insertManual.run(alphaUser.id, "Alpha Classified Spec", "SYS-AS", "SECRET");
    const mBetaPublic = insertManual.run(betaUser.id, "Beta Field Manual", "SYS-B", "RESTRICTED").lastInsertRowid;
    insertManual.run(adminUser.id, "Master OEM Manual", "SYS-OEM", "SECRET");

    // Log in multiple times to ensure session.id != user.user_id
    await request("POST", "/api/auth/login", { username: "op_alpha", password: "Alpha#123" });
    const alphaLogin = await request("POST", "/api/auth/login", { username: "op_alpha", password: "Alpha#123" });
    const alphaToken = alphaLogin.body.sessionToken;

    const betaLogin = await request("POST", "/api/auth/login", { username: "op_beta", password: "Beta#123" });
    const betaToken = betaLogin.body.sessionToken;

    const alphaManualsRes = await request("GET", "/api/ietm/manuals", null, alphaToken);
    assert.equal(alphaManualsRes.status, 200);
    assert.deepEqual(
      alphaManualsRes.body.map((m) => m.id),
      [Number(mAlphaPublic)],
      "op_alpha must ONLY see op_alpha's non-SECRET manual"
    );

    const betaManualsRes = await request("GET", "/api/ietm/manuals", null, betaToken);
    assert.equal(betaManualsRes.status, 200);
    assert.deepEqual(
      betaManualsRes.body.map((m) => m.id),
      [Number(mBetaPublic)],
      "op_beta must ONLY see op_beta's non-SECRET manual"
    );

    const adminManualsRes = await request("GET", "/api/ietm/manuals", null, admToken);
    assert.equal(adminManualsRes.status, 200);
    assert.ok(adminManualsRes.body.length >= 4, "Admin must see all manuals");

    // RBAC 403 checks
    const opUsers = await request("GET", "/api/auth/users", null, alphaToken);
    assert.equal(opUsers.status, 403);

    const opAudits = await request("GET", "/api/ietm/get-audits", null, alphaToken);
    assert.equal(opAudits.status, 403);

    const opCreateManual = await request("POST", "/api/ietm/manuals", { title: "Unauthorized" }, alphaToken);
    assert.equal(opCreateManual.status, 403);

    const opSettings = await request("POST", "/api/ietm/settings", { theme: "light" }, alphaToken);
    assert.equal(opSettings.status, 403);
  });
});

describe("Integration Tests: Level-4 Content Tree, Search, Hotspots, Annotations & Export/Import FK Integrity", () => {
  it("verifies full Level-4 authoring workflow, search, annotations, encrypted package roundtrip, and clean deletion", async () => {
    const admLogin = await request("POST", "/api/auth/login", {
      username: "admin1",
      password: "admin123",
    });
    const admToken = admLogin.body.sessionToken;

    const opLogin = await request("POST", "/api/auth/login", {
      username: "op_alpha",
      password: "Alpha#123",
    });
    const opToken = opLogin.body.sessionToken;

    // 1. Create Manual via REST API
    const createManualRes = await request(
      "POST",
      "/api/ietm/manuals",
      {
        title: "Quantum Carbine Level-4",
        weapon_system_id: "QCB-556",
        version: "2.0",
        security_classification: "RESTRICTED",
      },
      admToken
    );
    assert.equal(createManualRes.status, 200);
    const manualId = Number(createManualRes.body.id);

    // 2. Populate hierarchical modules, hotspots, inventory, parts, glossary, revisions
    const insertMod = db.prepare(
      "INSERT INTO modules (manual_id, parent_id, title, node_type, content_html, order_index) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const ch1 = Number(
      insertMod.run(
        manualId,
        null,
        "1.0 Safety & Overview",
        "chapter",
        `<p>Always inspect chamber safety latch. <img src="/assets/carbine/safety.png" /></p>`,
        1
      ).lastInsertRowid
    );
    const ipbMod = Number(
      insertMod.run(
        manualId,
        ch1,
        "1.1 Receiver IPB",
        "ipb",
        `<p>See <a href="#mod-${ch1}" data-module-id="${ch1}">Chapter 1</a></p><img src="ietm://asset/receiver.svg" />`,
        2
      ).lastInsertRowid
    );

    const saveSpotRes = await request(
      "POST",
      "/api/ietm/hotspots",
      {
        moduleId: ipbMod,
        hotspots: [{ x: 42, y: 58, width: 10, height: 10, target_module_id: ch1, label: "Safety Assembly" }],
      },
      admToken
    );
    assert.equal(saveSpotRes.status, 200);

    const invId = Number(
      db
        .prepare(
          "INSERT INTO inventory (part_number, nomenclature, nsn_niin, stock_level, critical_threshold) VALUES (?, ?, ?, ?, ?)"
        )
        .run("PN-QCB-001", "Safety Selector Spring", "1005-01-999-1234", 18, 5).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO module_parts (module_id, inventory_id, quantity_required, reference_designator) VALUES (?, ?, ?, ?)"
    ).run(ipbMod, invId, 1, "FIG1-01");

    db.prepare("INSERT INTO glossary (manual_id, term, abbreviation, definition, category) VALUES (?, ?, ?, ?, ?)").run(
      manualId,
      "Receiver",
      "RCV",
      "Main housing assembly",
      "Hardware"
    );
    db.prepare(
      "INSERT INTO revisions (manual_id, version, change_details, author, pdf_path) VALUES (?, ?, ?, ?, ?)"
    ).run(manualId, "Rev 2.0", "Updated torque chart", "OEM", null);

    const revRes = await request("GET", `/api/ietm/revisions/${manualId}`, null, opToken);
    assert.equal(revRes.status, 200);
    assert.equal(revRes.body[0].version, "Rev 2.0");

    // 3. Query Tree, Content, Hotspots, Parts, Link Check, Search
    const treeRes = await request("GET", `/api/ietm/tree/${manualId}`, null, opToken);
    assert.equal(treeRes.status, 200);
    assert.equal(treeRes.body.length, 1);
    assert.equal(treeRes.body[0].children.length, 1);

    const spotsRes = await request("GET", `/api/ietm/hotspots/${ipbMod}`, null, opToken);
    assert.equal(spotsRes.status, 200);
    assert.equal(spotsRes.body[0].target_module_id, ch1);

    const partsRes = await request("GET", `/api/ietm/module-parts/${ipbMod}`, null, opToken);
    assert.equal(partsRes.status, 200);
    assert.equal(partsRes.body[0].part_number, "PN-QCB-001");

    const linkRes = await request("GET", `/api/ietm/check-links/${manualId}`, null, opToken);
    assert.equal(linkRes.status, 200);
    assert.equal(linkRes.body.status, "PASSED");

    const searchRes = await request("POST", "/api/ietm/search", { query: "chamber safety", category: "ALL" }, opToken);
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.body.some((r) => r.id === ch1));

    // 4. Annotations XSS stripping, private isolation, reply & moderation
    const postAnn = await request(
      "POST",
      "/api/ietm/annotations",
      { moduleId: ch1, text: "Check pin<script>evil()</script> clearance", isPrivate: false },
      opToken
    );
    assert.equal(postAnn.status, 200);
    const annId = Number(postAnn.body.id);

    const postPriv = await request(
      "POST",
      "/api/ietm/annotations",
      { moduleId: ch1, text: "Alpha personal note", isPrivate: true },
      opToken
    );
    assert.equal(postPriv.status, 200);

    const betaLogin = await request("POST", "/api/auth/login", { username: "op_beta", password: "Beta#123" });
    const betaViewAnns = await request("GET", `/api/ietm/annotations?moduleId=${ch1}`, null, betaLogin.body.sessionToken);
    assert.equal(betaViewAnns.body.length, 1, "op_beta must only see non-private annotation");
    assert.equal(betaViewAnns.body[0].text, "Check pin clearance", "Script tags must be stripped");

    const replyRes = await request(
      "POST",
      "/api/ietm/annotations/reply",
      { annotationId: annId, replyText: "Verified spec.<script>x()</script>" },
      admToken
    );
    assert.equal(replyRes.status, 200);

    const modRes = await request("POST", "/api/ietm/annotations/moderate", { id: annId, status: "approved" }, admToken);
    assert.equal(modRes.status, 200);

    // 5. Encrypted .ietm export/import round-trip & Foreign Key check
    const pkgPath = path.join(tmpDir, "qcb.ietm");
    const manualRow = db.prepare("SELECT * FROM manuals WHERE id = ?").get(manualId);
    const modRows = db.prepare("SELECT * FROM modules WHERE manual_id = ?").all(manualId);
    const hotspotRows = db.prepare("SELECT * FROM hotspots WHERE module_id IN (?, ?)").all(ch1, ipbMod);
    encryptData({ manual: manualRow, modules: modRows, hotspots: hotspotRows }, "PkgSecret#2026", pkgPath);

    const unpacked = decryptData(pkgPath, "PkgSecret#2026");
    const opAlphaRow = db.prepare("SELECT id FROM users WHERE username = 'op_alpha'").get();

    db.pragma("foreign_keys = OFF");
    let importedManualId;
    try {
      db.transaction(() => {
        importedManualId = Number(
          db
            .prepare(
              "INSERT INTO manuals (owner_id, title, version, weapon_system_id, security_classification) VALUES (?, ?, ?, ?, ?)"
            )
            .run(
              opAlphaRow.id,
              unpacked.manual.title + " (Imported)",
              unpacked.manual.version,
              unpacked.manual.weapon_system_id,
              unpacked.manual.security_classification
            ).lastInsertRowid
        );

        const idMap = {};
        for (const m of unpacked.modules) {
          const parentId = m.parent_id ? idMap[m.parent_id] : null;
          const rewritten = rewriteAssetUrls(m.content_html, {
            "/assets/carbine/safety.png": "ietm://asset/safety.png",
          });
          const newId = Number(
            insertMod.run(importedManualId, parentId, m.title, m.node_type, rewritten, m.order_index).lastInsertRowid
          );
          idMap[m.id] = newId;
        }
        for (const oldM of Object.values(idMap)) {
          const row = db.prepare("SELECT id, content_html FROM modules WHERE id = ?").get(oldM);
          const remapped = remapModuleLinks(row.content_html, idMap);
          db.prepare("UPDATE modules SET content_html = ? WHERE id = ?").run(remapped, row.id);
        }
        for (const h of unpacked.hotspots) {
          db.prepare(
            "INSERT INTO hotspots (module_id, x, y, width, height, target_module_id, label) VALUES (?, ?, ?, ?, ?, ?, ?)"
          ).run(idMap[h.module_id], h.x, h.y, h.width, h.height, idMap[h.target_module_id], h.label);
        }
      })();
    } finally {
      db.pragma("foreign_keys = ON");
    }

    const fkErrors = db.pragma("foreign_key_check");
    assert.equal(fkErrors.length, 0, "Foreign key integrity check must report 0 violations after import");

    const importedMods = db.prepare("SELECT * FROM modules WHERE manual_id = ?").all(importedManualId);
    assert.ok(importedMods.some((m) => m.content_html.includes("ietm://asset/safety.png")));
    const importedIpb = importedMods.find((m) => m.node_type === "ipb");
    assert.ok(!importedIpb.content_html.includes(`#mod-${ch1}`), "Cross-module anchor must be remapped to new ID");

    // 6. Security checks: unauthenticated API rejected & traversal neutralized
    const unauth = await request("GET", "/api/ietm/manuals");
    assert.equal(unauth.status, 401);

    const traversal = await request("GET", "/..%2f..%2fwindows%2fsystem32%2fcmd.exe");
    assert.ok(!traversal.raw.includes("Microsoft Corporation") && traversal.status !== 500);

    const malformedUri = await request("GET", "/%E0%A4%A");
    assert.ok(malformedUri.status !== 500, "Malformed percent encoding must not cause HTTP 500");
  });
});

describe("Integration Tests: Remaining LAN REST Parity, Admin CRUD, Glossary, Inventory, Search & Media Streaming", () => {
  it("supports Admin user management CRUD, audits, settings, and consolidated reporting", async () => {
    const admLogin = await request("POST", "/api/auth/login", { username: "admin1", password: "admin123" });
    const admToken = admLogin.body.sessionToken;
    const admId = admLogin.body.user.id;

    // Create -> list -> update -> prevent self-delete -> delete
    const created = await request(
      "POST",
      "/api/auth/create-user",
      { username: "crud_user", password: "CrudPass#1", role: "maintainer", accessLevel: 2, unitCode: "U-10" },
      admToken
    );
    assert.equal(created.status, 200);

    const listRes = await request("GET", "/api/auth/users", null, admToken);
    assert.equal(listRes.status, 200);
    const target = listRes.body.find((u) => u.username === "crud_user");
    assert.ok(target && !target.password, "User list must not expose password hashes");

    const updRes = await request(
      "PUT",
      `/api/auth/users/${target.id}`,
      { username: "crud_user_v2", role: "admin", accessLevel: 3, unitCode: "U-99", password: "Updated#2" },
      admToken
    );
    assert.equal(updRes.status, 200);

    const selfDel = await request("DELETE", `/api/auth/users/${admId}`, null, admToken);
    assert.equal(selfDel.status, 400, "Admin cannot delete own active account");

    const delRes = await request("DELETE", `/api/auth/users/${target.id}`, null, admToken);
    assert.equal(delRes.status, 200);

    // Settings GET/POST
    const saveSet = await request("POST", "/api/ietm/settings", { idle_timeout_minutes: "20" }, admToken);
    assert.equal(saveSet.status, 200);
    const getSet = await request("GET", "/api/ietm/settings", null, admToken);
    assert.equal(getSet.status, 200);
    assert.equal(getSet.body.idle_timeout_minutes, "20");

    // Audits & consolidated report
    const audits = await request("GET", "/api/ietm/get-audits", null, admToken);
    assert.equal(audits.status, 200);
    assert.ok(Array.isArray(audits.body) && audits.body.length > 0);

    const report = await request("POST", "/api/ietm/report", { userId: "ALL" }, admToken);
    assert.equal(report.status, 200);
    assert.equal(report.body.success, true);
    assert.ok(Array.isArray(report.body.audits) && Array.isArray(report.body.annotations));
  });

  it("covers Module REST CRUD, Inventory, Glossary, Suggestions, History, Assets, PDF Search, Bookmarks & Cascade Delete", async () => {
    const admLogin = await request("POST", "/api/auth/login", { username: "admin1", password: "admin123" });
    const admToken = admLogin.body.sessionToken;
    const opLogin = await request("POST", "/api/auth/login", { username: "op_alpha", password: "Alpha#123" });
    const opToken = opLogin.body.sessionToken;

    const manRes = await request(
      "POST",
      "/api/ietm/manuals",
      { title: "REST Parity Manual", weapon_system_id: "RP-1", version: "1.1" },
      admToken
    );
    const manId = Number(manRes.body.id);

    // Module POST -> PUT -> child -> DELETE cascade
    const rootModRes = await request(
      "POST",
      "/api/ietm/modules",
      { manualId: manId, title: "Root Chapter", type: "chapter", content: "<p>Initial</p>" },
      admToken
    );
    assert.equal(rootModRes.status, 200);
    const rootModId = Number(rootModRes.body.id);

    const childModRes = await request(
      "POST",
      "/api/ietm/modules",
      { manualId: manId, parentId: rootModId, title: "Child Spec", type: "ipb", content: "<p>Barrel pin</p>" },
      admToken
    );
    assert.equal(childModRes.status, 200);
    const childModId = Number(childModRes.body.id);

    const updMod = await request(
      "PUT",
      `/api/ietm/modules/${childModId}`,
      { title: "Child Spec Rev2", type: "ipb", content: "<p>Updated barrel pin</p>", bgColor: "#111827" },
      admToken
    );
    assert.equal(updMod.status, 200);

    // Inventory & Module Parts mapping
    const addInv = await request(
      "POST",
      "/api/ietm/inventory",
      { partNo: "PN-REST-77", nomenclature: "Locking Lug", nsn: "1005-77-111", stock: 12, threshold: 4 },
      admToken
    );
    assert.equal(addInv.status, 200);
    const invList = await request("GET", "/api/ietm/inventory", null, opToken);
    assert.equal(invList.status, 200);
    const invItem = invList.body.find((i) => i.part_number === "PN-REST-77");
    assert.ok(invItem);

    const mapPart = await request(
      "POST",
      "/api/ietm/module-parts",
      { moduleId: childModId, mappedParts: [{ inventory_id: invItem.id, reference_designator: "FIG2-09" }] },
      admToken
    );
    assert.equal(mapPart.status, 200);

    // Glossary CRUD
    const addGloss = await request(
      "POST",
      "/api/ietm/glossary",
      { manualId: manId, term: "Bolt", abbreviation: "BLT", definition: "Locking breech piece", category: "Parts" },
      admToken
    );
    assert.equal(addGloss.status, 200);
    const glossId = Number(addGloss.body.id);
    assert.equal(
      (await request("PUT", `/api/ietm/glossary/${glossId}`, { term: "Bolt Carrier", abbreviation: "BCG", definition: "Carrier assembly", category: "Parts" }, admToken)).status,
      200
    );
    const glossList = await request("GET", `/api/ietm/glossary/${manId}`, null, opToken);
    assert.ok(glossList.body.some((g) => g.term === "Bolt Carrier"));
    assert.equal((await request("DELETE", `/api/ietm/glossary/${glossId}`, null, admToken)).status, 200);

    // Suggestions, History & PDF Search
    const addSugg = await request("POST", "/api/ietm/suggestions", { keyword: "Locking Lug", category: "Parts", targetModuleId: childModId }, admToken);
    assert.equal(addSugg.status, 200);
    const suggList = await request("GET", "/api/ietm/suggestions?q=Locking", null, opToken);
    assert.ok(suggList.body.some((s) => s.keyword === "Locking Lug"));
    assert.equal((await request("DELETE", `/api/ietm/suggestions/${addSugg.body.id}`, null, admToken)).status, 200);

    assert.equal((await request("POST", "/api/ietm/search-history", { query: "Barrel pin", filters: { cat: "ALL" } }, opToken)).status, 200);
    const hist = await request("GET", `/api/ietm/search-history/${opLogin.body.user.id}`, null, opToken);
    assert.ok(hist.body.some((h) => h.query === "Barrel pin"));
    assert.equal((await request("DELETE", `/api/ietm/search-history/${opLogin.body.user.id}`, null, opToken)).status, 200);

    // Assets & PDF search
    const pdfAsset = await request(
      "POST",
      "/api/ietm/assets",
      { manualId: manId, moduleId: childModId, assetType: "pdf_manual", title: "Armorers Field Guide", filePath: "/docs/armorer.pdf" },
      admToken
    );
    assert.equal(pdfAsset.status, 200);
    const pdfSearch = await request("POST", "/api/ietm/search-pdf", { keyword: "Armorers", manualId: manId }, opToken);
    assert.equal(pdfSearch.status, 200);
    assert.equal(pdfSearch.body.pdfAssets.length, 1);
    const assetList = await request("GET", `/api/ietm/assets?manualId=${manId}&assetType=pdf_manual`, null, opToken);
    assert.equal(assetList.body.length, 1);
    assert.equal((await request("DELETE", `/api/ietm/assets/${pdfAsset.body.id}`, null, admToken)).status, 200);

    // Bookmarks + Annotations/All + Delete Annotation + RBAC
    assert.equal((await request("POST", "/api/ietm/bookmarks/toggle", { moduleId: childModId }, opToken)).status, 200);
    const bms = await request("GET", `/api/ietm/bookmarks/${opLogin.body.user.id}`, null, opToken);
    assert.ok(bms.body.some((m) => m.id === childModId));

    const ann = await request("POST", "/api/ietm/annotations", { moduleId: childModId, text: "Field observation", isPrivate: false }, opToken);
    const allAnns = await request("GET", "/api/ietm/annotations/all", null, admToken);
    assert.ok(allAnns.body.some((a) => a.id === ann.body.id));
    assert.equal((await request("DELETE", `/api/ietm/annotations/${ann.body.id}`, null, opToken)).status, 200);

    // Revisions POST + GET
    const addRev = await request("POST", "/api/ietm/revisions", { manualId: manId, version: "1.2", changeDetails: "Field errata" }, admToken);
    assert.equal(addRev.status, 200);

    // Desktop-only 501 Parity
    const desktopNotice = await request("POST", "/api/ietm/backup", {}, admToken);
    assert.equal(desktopNotice.status, 501);
    assert.equal(desktopNotice.body.desktopOnly, true);

    // Module cascade delete & Manual cascade delete
    assert.equal((await request("DELETE", `/api/ietm/modules/${rootModId}`, null, admToken)).status, 200);
    assert.equal(db.prepare("SELECT count(*) as c FROM modules WHERE manual_id = ?").get(manId).c, 0);
    assert.equal((await request("DELETE", `/api/ietm/manuals/${manId}`, null, admToken)).status, 200);
    assert.equal(db.prepare("SELECT count(*) as c FROM manuals WHERE id = ?").get(manId).c, 0);
  });

  it("serves static SVG assets, 206 Partial Content video range streams, and 416 out-of-range guards", async () => {
    const svgRes = await request("GET", "/diagram.svg");
    assert.equal(svgRes.status, 200);
    assert.ok(svgRes.headers["content-type"].includes("image/svg+xml"));

    const rangeRes = await request("GET", "/sample-video.mp4", null, null, { Range: "bytes=0-1023" });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers["content-range"], `bytes 0-1023/${videoPayload.length}`);
    assert.equal(rangeRes.buf.length, 1024);
    assert.ok(rangeRes.buf.equals(videoPayload.subarray(0, 1024)), "Streamed byte slice must match video bytes exactly");

    const invalidRange = await request("GET", "/sample-video.mp4", null, null, { Range: `bytes=999999-1000000` });
    assert.equal(invalidRange.status, 416);
  });
});
