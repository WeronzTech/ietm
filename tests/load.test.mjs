import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import bcrypt from "bcryptjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ietm_load_"));
process.env.IETM_DB_PATH = path.join(tmpDir, "ietm_load.db");
process.env.IETM_SKIP_CWD_PROVISION = "1";

const { db, initDb } = await import("../electron/database.js");
const { createIetmServer } = await import("../electron/server.js");

let server;
let port;
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const publicTmpDir = path.join(tmpDir, "public_load");
fs.mkdirSync(publicTmpDir, { recursive: true });
fs.writeFileSync(path.join(publicTmpDir, "training.mp4"), Buffer.alloc(256 * 1024, 0x55));
fs.writeFileSync(path.join(publicTmpDir, "schematic.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><rect width='100' height='100'/></svg>");

const OPERATOR_COUNT = 30;
let operatorCreds = [];
let manualId;
let moduleIds = [];
let tokens = [];

function httpCall(method, reqPath, body = null, token = null, extraHeaders = {}) {
  const start = performance.now();
  return new Promise((resolve) => {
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
        agent,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            latencyMs: performance.now() - start,
            ok: res.statusCode >= 200 && res.statusCode < 300,
          });
        });
      }
    );
    req.on("error", (err) => {
      resolve({
        status: 0,
        latencyMs: performance.now() - start,
        ok: false,
        error: err.message,
      });
    });
    if (body !== null) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

function httpCallJson(method, reqPath, body = null, token = null) {
  const start = performance.now();
  return new Promise((resolve) => {
    const headers = {};
    if (body !== null) headers["Content-Type"] = "application/json";
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
        agent,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch (e) {}
          resolve({
            status: res.statusCode,
            latencyMs: performance.now() - start,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            body: json,
          });
        });
      }
    );
    req.on("error", (err) => {
      resolve({ status: 0, latencyMs: performance.now() - start, ok: false, error: err.message });
    });
    if (body !== null) req.write(JSON.stringify(body));
    req.end();
  });
}

function computeStats(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return {
    count: sorted.length,
    avgMs: +(sum / sorted.length).toFixed(2),
    p50Ms: +pct(50).toFixed(2),
    p95Ms: +pct(95).toFixed(2),
    p99Ms: +pct(99).toFixed(2),
    maxMs: +sorted[sorted.length - 1].toFixed(2),
  };
}

before(async () => {
  initDb();

  // Seed 30 operators + 1 large 50-module manual inside one transaction
  const sharedHash = bcrypt.hashSync("LoadTest#2026", 8);
  db.transaction(() => {
    const insUser = db.prepare(
      "INSERT INTO users (username, password, role, access_level, unit_code) VALUES (?, ?, 'operator', 1, ?)"
    );
    for (let i = 1; i <= OPERATOR_COUNT; i++) {
      const uname = `load_op_${i}`;
      const info = insUser.run(uname, sharedHash, `UNIT-${i}`);
      operatorCreds.push({ id: Number(info.lastInsertRowid), username: uname, password: "LoadTest#2026" });
    }

    manualId = Number(
      db
        .prepare(
          "INSERT INTO manuals (owner_id, title, version, weapon_system_id, security_classification) VALUES (?, ?, '4.2', 'LOAD-SYS', 'UNCLASSIFIED')"
        )
        .run(operatorCreds[0].id, "High-Density Technical Manual").lastInsertRowid
    );

    const insMod = db.prepare(
      "INSERT INTO modules (manual_id, parent_id, title, node_type, content_html, order_index) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const insHot = db.prepare(
      "INSERT INTO hotspots (module_id, x, y, width, height, target_module_id, label) VALUES (?, ?, ?, 10, 10, ?, ?)"
    );
    const invId = Number(
      db
        .prepare("INSERT INTO inventory (part_number, nomenclature, nsn_niin, stock_level, critical_threshold) VALUES (?, ?, ?, 50, 5)")
        .run("PN-LOAD-1", "Bolt Carrier Pin", "1005-00-111-2222").lastInsertRowid
    );
    const insMP = db.prepare(
      "INSERT INTO module_parts (module_id, inventory_id, quantity_required, reference_designator) VALUES (?, ?, 2, ?)"
    );

    let lastChapterId = null;
    for (let m = 1; m <= 50; m++) {
      const isChap = m % 5 === 1;
      const html = `<h2>Section ${m}: Inspection & Safety Torque</h2><p>${"Verify alignment and lubrication before operation. ".repeat(
        15
      )}</p><img src="ietm://asset/fig_${m}.png" />`;
      const modId = Number(
        insMod.run(
          manualId,
          isChap ? null : lastChapterId,
          `Module ${m} Maintenance`,
          isChap ? "chapter" : m % 5 === 0 ? "ipb" : "procedure",
          html,
          m
        ).lastInsertRowid
      );
      if (isChap) lastChapterId = modId;
      moduleIds.push(modId);
      if (m % 5 === 0) {
        insHot.run(modId, 25, 45, lastChapterId, `Pin ${m}`);
        insMP.run(modId, invId, `FIG-${m}`);
      }
    }
  })();

  server = createIetmServer(0, { publicPath: publicTmpDir });
  await new Promise((resolve) => {
    if (server.listening) return resolve();
    server.once("listening", resolve);
  });
  port = server.address().port;
});

after(async () => {
  agent.destroy();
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

describe("Load Tests: Tactical LAN Server Concurrency & Latency SLA", () => {
  it("handles 30 simultaneous operator logins with 100% success and unique session tokens", async () => {
    const start = performance.now();
    const results = await Promise.all(
      operatorCreds.map((c) => httpCallJson("POST", "/api/auth/login", { username: c.username, password: c.password }))
    );
    const totalMs = performance.now() - start;

    const failed = results.filter((r) => !r.ok || !r.body?.sessionToken);
    assert.equal(failed.length, 0, `Login spike failures: ${JSON.stringify(failed.slice(0, 3))}`);

    tokens = results.map((r) => r.body.sessionToken);
    const uniqueTokens = new Set(tokens);
    assert.equal(uniqueTokens.size, OPERATOR_COUNT, "All concurrent session tokens must be distinct");

    const stats = computeStats(results.map((r) => r.latencyMs));
    console.log(
      `[LOAD-AUTH] 30 concurrent logins -> total=${totalMs.toFixed(1)}ms | avg=${stats.avgMs}ms | p95=${stats.p95Ms}ms | max=${stats.maxMs}ms`
    );
  });

  it("sustains 900 mixed read requests across 30 concurrent operators within JSG 0852 <= 1,000ms SLA", async () => {
    const REQUESTS_PER_WORKER = 30; // 30 * 30 = 900 requests
    const suiteStart = performance.now();

    const workerPromises = Array.from({ length: OPERATOR_COUNT }, async (_, workerIdx) => {
      const token = tokens[workerIdx];
      const results = [];
      for (let step = 0; step < REQUESTS_PER_WORKER; step++) {
        const modId = moduleIds[(workerIdx + step) % moduleIds.length];
        const routePick = step % 6;
        if (routePick === 0) {
          results.push(await httpCall("GET", "/api/ietm/manuals", null, token));
        } else if (routePick === 1) {
          results.push(await httpCall("GET", `/api/ietm/tree/${manualId}`, null, token));
        } else if (routePick === 2) {
          results.push(await httpCall("GET", `/api/ietm/content/${modId}`, null, token));
        } else if (routePick === 3) {
          results.push(await httpCall("POST", "/api/ietm/search", { query: "Safety Torque", category: "ALL" }, token));
        } else if (routePick === 4) {
          results.push(await httpCall("GET", `/api/ietm/hotspots/${modId}`, null, token));
        } else {
          results.push(await httpCall("GET", `/api/ietm/module-parts/${modId}`, null, token));
        }
      }
      return results;
    });

    const allResults = (await Promise.all(workerPromises)).flat();
    const totalSec = (performance.now() - suiteStart) / 1000;
    const failures = allResults.filter((r) => !r.ok);
    const stats = computeStats(allResults.map((r) => r.latencyMs));
    const rps = +(allResults.length / totalSec).toFixed(1);

    console.log(
      `[LOAD-READ] ${allResults.length} mixed requests (30 concurrent workers) -> ${rps} req/s | p50=${stats.p50Ms}ms | p95=${stats.p95Ms}ms | p99=${stats.p99Ms}ms | max=${stats.maxMs}ms | errors=${failures.length}`
    );

    assert.equal(failures.length, 0, "Zero HTTP/socket failures allowed under mixed LAN read load");
    assert.ok(stats.p95Ms <= 1000, `p95 latency (${stats.p95Ms}ms) must satisfy JSG 0852 <= 1,000ms SLA`);
    assert.ok(stats.maxMs <= 1000, `Max latency (${stats.maxMs}ms) must satisfy JSG 0852 <= 1,000ms SLA`);
  });

  it("handles 300 concurrent write+read operations (audit logs & bookmarks) with zero SQLITE_BUSY errors", async () => {
    const OPS_PER_WORKER = 10; // 30 * 10 = 300 mixed write+read ops
    const beforeAudits = db.prepare("SELECT count(*) as c FROM audit_logs").get().c;
    const suiteStart = performance.now();

    const workerPromises = Array.from({ length: OPERATOR_COUNT }, async (_, workerIdx) => {
      const token = tokens[workerIdx];
      const results = [];
      for (let i = 0; i < OPS_PER_WORKER; i++) {
        const modId = moduleIds[(workerIdx * 3 + i) % moduleIds.length];
        if (i % 3 === 0) {
          results.push(
            await httpCall(
              "POST",
              "/api/ietm/log-audit",
              { action: "VIEW_MODULE", target: `Load worker ${workerIdx} step ${i}` },
              token
            )
          );
        } else if (i % 3 === 1) {
          results.push(await httpCall("POST", "/api/ietm/bookmarks/toggle", { moduleId: modId }, token));
        } else {
          results.push(await httpCall("GET", `/api/ietm/content/${modId}`, null, token));
        }
      }
      return results;
    });

    const allResults = (await Promise.all(workerPromises)).flat();
    const totalSec = (performance.now() - suiteStart) / 1000;
    const failures = allResults.filter((r) => !r.ok);
    const stats = computeStats(allResults.map((r) => r.latencyMs));
    const rps = +(allResults.length / totalSec).toFixed(1);

    const afterAudits = db.prepare("SELECT count(*) as c FROM audit_logs").get().c;
    const expectedAuditWrites = OPERATOR_COUNT * 4; // i = 0, 3, 6, 9

    console.log(
      `[LOAD-RW]   ${allResults.length} concurrent R/W requests -> ${rps} req/s | p50=${stats.p50Ms}ms | p95=${stats.p95Ms}ms | max=${stats.maxMs}ms | errors=${failures.length}`
    );

    assert.equal(failures.length, 0, "Zero SQLITE_BUSY / HTTP 500 failures allowed during concurrent writes");
    assert.equal(afterAudits - beforeAudits, expectedAuditWrites, "All concurrent audit writes must persist durably");
    assert.ok(stats.p95Ms <= 1000, `R/W p95 latency (${stats.p95Ms}ms) must be <= 1,000ms`);
  });

  it("streams 300 concurrent static & video byte-range requests with zero dropped chunks", async () => {
    const CHUNKS_PER_WORKER = 10;
    const suiteStart = performance.now();

    const workerPromises = Array.from({ length: OPERATOR_COUNT }, async (_, workerIdx) => {
      const results = [];
      for (let i = 0; i < CHUNKS_PER_WORKER; i++) {
        if (i % 2 === 0) {
          const offset = (i * 8192) % (200 * 1024);
          results.push(
            await httpCall("GET", "/training.mp4", null, null, {
              Range: `bytes=${offset}-${offset + 16383}`,
            })
          );
        } else {
          results.push(await httpCall("GET", "/schematic.svg"));
        }
      }
      return results;
    });

    const allResults = (await Promise.all(workerPromises)).flat();
    const totalSec = (performance.now() - suiteStart) / 1000;
    const failures = allResults.filter((r) => !r.ok);
    const stats = computeStats(allResults.map((r) => r.latencyMs));
    const rps = +(allResults.length / totalSec).toFixed(1);

    console.log(
      `[LOAD-MEDIA] ${allResults.length} concurrent media/range requests -> ${rps} req/s | p50=${stats.p50Ms}ms | p95=${stats.p95Ms}ms | max=${stats.maxMs}ms | errors=${failures.length}`
    );

    assert.equal(failures.length, 0, "All static and 206 Range streams must succeed");
    assert.ok(stats.p95Ms <= 1000, `Media streaming p95 (${stats.p95Ms}ms) must be <= 1,000ms`);
  });
});
