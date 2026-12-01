import electron from "electron";
const { app, BrowserWindow, dialog } = electron;
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import bcrypt from "bcryptjs";

const e2eLogPath = process.env.IETM_E2E_LOG;
function logLine(msg, isErr = false) {
  if (isErr) console.error(msg);
  else console.log(msg);
  if (e2eLogPath) {
    try { fs.appendFileSync(e2eLogPath, msg + "\n"); } catch (e) {}
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ietm_e2e_"));
const tmpUserData = path.join(tmpDir, "userData");
const tmpReleaseDir = path.join(tmpDir, "release");
fs.mkdirSync(tmpUserData, { recursive: true });
fs.mkdirSync(tmpReleaseDir, { recursive: true });

// Isolate Electron userData, DB, Provisioning, Release output, and LAN port
app.setPath("userData", tmpUserData);
process.env.NODE_ENV = "production";
process.env.IETM_HEADLESS = "1";
process.env.IETM_LAN_PORT = "0";
process.env.IETM_DB_PATH = path.join(tmpDir, "e2e_core.db");
process.env.IETM_SKIP_CWD_PROVISION = "1";
process.env.IETM_RELEASE_DIR = tmpReleaseDir;

// Deterministic native dialog mocks for automated E2E file workflows
const dialogQueue = {
  save: [],
  open: [],
};
dialog.showSaveDialog = async () => {
  const next = dialogQueue.save.shift();
  return next ? { canceled: false, filePath: next } : { canceled: true, filePath: undefined };
};
dialog.showOpenDialog = async () => {
  const next = dialogQueue.open.shift();
  return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] };
};

// Track uncaught errors
const runtimeErrors = [];
process.on("uncaughtException", (err) => runtimeErrors.push(err));
process.on("unhandledRejection", (err) => runtimeErrors.push(err));

// Boot actual main process (database, IPC handlers, ietm:// protocol, LAN server, BrowserWindow)
await import("../electron/main.js");

function cleanup() {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (e) {}
}

async function waitForWindow() {
  for (let i = 0; i < 60; i++) {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length > 0) return wins[0];
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Electron BrowserWindow");
}

async function waitForLoad(win) {
  if (!win.webContents.isLoading()) return;
  await new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
}

async function exec(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

async function runE2E() {
  logLine("=========================================================");
  logLine("   ELECTRON DESKTOP IPC + CHROMIUM REACT E2E SUITE");
  logLine("=========================================================");

  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    dialogQueue.save.length = 0;
    dialogQueue.open.length = 0;
    try {
      await fn();
      passed++;
      logLine(`[PASS] ${name}`);
    } catch (err) {
      failed++;
      logLine(`[FAIL] ${name}: ${err?.stack || err}`, true);
    }
  }

  await app.whenReady();
  const win = await waitForWindow();
  await waitForLoad(win);

  // Give React a brief tick to mount initial route
  await new Promise((r) => setTimeout(r, 400));

  await test("1. React App boots in Chromium BrowserWindow with window.api preload bridge", async () => {
    const info = await exec(
      win,
      `(() => ({
        titleText: document.body.innerText,
        hasApi: typeof window.api === 'object' && typeof window.api.login === 'function'
      }))()`
    );
    assert.ok(info.hasApi, "Preload contextBridge window.api must be exposed");
    assert.ok(info.titleText.includes("IETM SECURE PORTAL"), "Login portal must render on launch");
  });

  await test("2. Real Login UI authenticates superadmin into Dashboard", async () => {
    const loggedIn = await exec(
      win,
      `(async () => {
        const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const userInput = document.querySelector('input[placeholder*="superadmin"]');
        const passInput = document.querySelector('input[type="password"]');
        setVal.call(userInput, 'superadmin');
        userInput.dispatchEvent(new Event('input', { bubbles: true }));
        setVal.call(passInput, 'admin123');
        passInput.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('button[type="submit"]').click();
        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('Sign Out')) return document.body.innerText;
        }
        return document.body.innerText;
      })()`
    );
    assert.ok(loggedIn.includes("Sign Out"), "Authenticated shell with Sign Out button should render");
  });

  // Prepare mock PNG asset file for uploadAsset + .ietm export/import + ietm:// protocol test
  const samplePngPath = path.join(tmpDir, "test_diagram.png");
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  fs.writeFileSync(samplePngPath, pngHeader);

  const exportPkgPath = path.join(tmpDir, "desktop_transfer.ietm");
  const backupDbPath = path.join(tmpDir, "backup_test.db");

  let createdManualId = null;
  let uploadedAssetUrl = null;
  let operatorId = null;

  await test("3. IPC CRUD: Manuals, Modules, Asset Upload, Hotspots, Diagnostics & Inventory", async () => {
    dialogQueue.open.push(samplePngPath);

    const res = await exec(
      win,
      `(async () => {
        const users = await window.api.getUsers();
        const op = users.find(u => u.username === 'operator1');

        const assetUrl = await window.api.uploadAsset();
        const mRes = await window.api.createManual({
          title: 'E2E Desktop Carbine Manual',
          description: 'Full E2E Test Publication',
          version: '4.2',
          weaponSystemId: 'E2E-G72',
          securityClassification: 'RESTRICTED',
          ownerId: 1
        });

        const longParagraphs = Array.from({ length: 40 }, (_, i) => '<p>Torque calibration step #' + (i + 1) + ': verify alignment.</p>').join('');
        const ch = await window.api.addModule({
          manualId: mRes.id,
          parentId: null,
          title: '1.0 E2E Overview & Torque',
          type: 'chapter',
          content: '<h2>Technical Overview</h2><img src="' + assetUrl + '" />' + longParagraphs,
          bgColor: '#0B0E11'
        });

        const ipb = await window.api.addModule({
          manualId: mRes.id,
          parentId: ch.id,
          title: '1.1 Interactive Receiver IPB',
          type: 'ipb',
          content: '<p>See <a href="#mod-' + ch.id + '" data-module-id="' + ch.id + '">Overview</a></p><img src="' + assetUrl + '" />'
        });

        await window.api.saveHotspots({
          moduleId: ipb.id,
          hotspots: [{ x: 35, y: 65, width: 10, height: 10, target_module_id: ch.id, label: 'Barrel Pin' }]
        });
        const spots = await window.api.getHotspots(ipb.id);

        await window.api.saveDiagnostic({
          moduleId: ipb.id,
          question: 'Is extractor spring intact?',
          yesModuleId: ch.id,
          noModuleId: null
        });
        const diag = await window.api.getDiagnostic(ipb.id);
        const tsNode = await window.api.getTroubleshootNode({ nodeId: 'start' });

        await window.api.addInventory({
          partNo: 'PN-E2E-100',
          nomenclature: 'Extractor Pin',
          nsn: '1005-E2E-100',
          stock: 15,
          threshold: 5
        });
        const inv = await window.api.getInventory();
        const item = inv.find(x => x.part_number === 'PN-E2E-100');
        await window.api.addModulePart({ moduleId: ipb.id, inventoryId: item.id, qty: 2, refDes: 'FIG1-E2E' });
        const modParts = await window.api.getModuleParts(ipb.id);

        await window.api.addRevision({ manualId: mRes.id, version: '4.2', changeDetails: 'E2E baseline', author: 'QA', pdfPath: null });
        const revs = await window.api.getRevisions(mRes.id);

        await window.api.addGlossary({ manualId: mRes.id, term: 'Extractor', abbreviation: 'EXT', definition: 'Case removal claw', category: 'Parts' });
        const gloss = await window.api.getGlossary(mRes.id);

        const links = await window.api.checkLinks(mRes.id);

        return {
          opId: op.id,
          assetUrl,
          manualId: mRes.id,
          chId: ch.id,
          ipbId: ipb.id,
          spotsCount: spots.length,
          diagQuestion: diag?.question,
          tsQuestion: tsNode?.question,
          modPartsCount: modParts.length,
          revsCount: revs.length,
          glossCount: gloss.length,
          linksTotalIssues: links?.totalIssues,
          linksScanned: links?.scannedModules
        };
      })()`
    );

    assert.ok(res.assetUrl && res.assetUrl.startsWith("ietm://asset/"), "uploadAsset must return ietm://asset/ URL");
    assert.equal(res.spotsCount, 1);
    assert.equal(res.diagQuestion, "Is extractor spring intact?");
    assert.ok(res.tsQuestion);
    assert.equal(res.modPartsCount, 1);
    assert.equal(res.revsCount, 1);
    assert.ok(res.glossCount >= 1);
    assert.equal(res.linksScanned, 2);
    assert.equal(res.linksTotalIssues, 0);

    createdManualId = res.manualId;
    uploadedAssetUrl = res.assetUrl;
    operatorId = res.opId;
  });

  await test("4. Custom ietm:// protocol serves uploaded binary PNG inside Chromium", async () => {
    const fetchResult = await exec(
      win,
      `(async () => {
        const r = await fetch(${JSON.stringify(uploadedAssetUrl)});
        const buf = new Uint8Array(await r.arrayBuffer());
        return { status: r.status, firstFour: Array.from(buf.slice(0, 4)) };
      })()`
    );
    assert.equal(fetchResult.status, 200, "ietm:// asset must resolve with HTTP 200 inside Electron renderer");
    assert.deepEqual(fetchResult.firstFour, [0x89, 0x50, 0x4e, 0x47], "Served PNG bytes must match uploaded binary");
  });

  await test("5. IPC .ietm Encrypted Export, Asset Removal, Import & Operator Silo Enforcement", async () => {
    dialogQueue.save.push(exportPkgPath);
    const expRes = await exec(
      win,
      `window.api.exportManual({ manualId: ${createdManualId}, passkey: 'E2ESecure#99' })`
    );
    assert.equal(expRes.success, true, "Encrypted .ietm export must succeed");
    assert.ok(fs.existsSync(exportPkgPath), "Exported .ietm file must exist on disk");

    // Remove the asset from userData so import proves it unpacks fresh from .ietm!
    const assetsDir = path.join(tmpUserData, "assets");
    for (const f of fs.readdirSync(assetsDir)) {
      if (f.includes("test_diagram.png")) fs.rmSync(path.join(assetsDir, f), { force: true });
    }

    dialogQueue.open.push(exportPkgPath);
    const impRes = await exec(
      win,
      `window.api.importManual({ passkey: 'E2ESecure#99', userId: ${operatorId} })`
    );
    assert.equal(impRes.success, true, "Encrypted .ietm import under operator1 must succeed");

    // Verify operator1 sees imported manual, while another non-owner operator sees 0 manuals
    const siloCheck = await exec(
      win,
      `(async () => {
        const op1Manuals = await window.api.getManuals({ role: 'operator', userId: ${operatorId} });
        const otherManuals = await window.api.getManuals({ role: 'operator', userId: 999999 });
        const adminManuals = await window.api.getManuals({ role: 'admin', userId: 1 });
        return { op1Count: op1Manuals.length, otherCount: otherManuals.length, adminCount: adminManuals.length };
      })()`
    );
    assert.equal(siloCheck.op1Count, 1, "operator1 must see their 1 imported manual");
    assert.equal(siloCheck.otherCount, 0, "Other operator must see 0 manuals from operator1");
    assert.ok(siloCheck.adminCount >= 2, "Admin must see both original and imported manuals");

    // Verify image was unpacked back to userData/assets and resolves via ietm://
    const importedFetch = await exec(
      win,
      `(async () => {
        const op1Manuals = await window.api.getManuals({ role: 'operator', userId: ${operatorId} });
        const tree = await window.api.getManualTree(op1Manuals[0].id);
        const mod = await window.api.getModuleContent(tree[0].id);
        const match = mod.content_html.match(/ietm:\\/\\/asset\\/[^"'\\s<>]+/);
        const r = await fetch(match[0]);
        return { url: match[0], status: r.status };
      })()`
    );
    assert.equal(importedFetch.status, 200, "Unpacked imported asset must resolve via ietm://");
  });

  await test("6. IPC Client Package Generator creates 0-manual DB + client-provision.json + handover receipt", async () => {
    const pkgRes = await exec(
      win,
      `window.api.generateCustomerPackage({
        companyName: 'E2E_REGIMENT',
        operatorUsername: 'regiment_op',
        operatorPassword: 'RegimentOp#1',
        adminUsername: 'regiment_adm',
        adminPassword: 'RegimentAdm#1',
        selectedManualIds: []
      })`
    );
    assert.equal(pkgRes.success, true, pkgRes.message);
    assert.ok(fs.existsSync(pkgRes.path), "Customer DB file must exist");
    assert.ok(fs.existsSync(path.join(pkgRes.directory, "client-provision.json")));
    assert.ok(fs.existsSync(path.join(pkgRes.directory, "CLIENT_CREDENTIALS_HANDOVER.txt")));

    const custDb = new Database(pkgRes.path);
    custDb.pragma("cipher='sqlcipher'");
    custDb.pragma("key='SECRET-MILITARY-KEY-CHANGE-THIS'");
    const manualCnt = custDb.prepare("SELECT count(*) as c FROM manuals").get().c;
    const users = custDb.prepare("SELECT username, password, role FROM users").all();
    custDb.close();

    assert.equal(manualCnt, 0, "Generated client DB must contain 0 default manuals");
    assert.equal(users.length, 2);
    const opUser = users.find((u) => u.username === "regiment_op");
    assert.ok(opUser && bcrypt.compareSync("RegimentOp#1", opUser.password));
  });

  await test("7. IPC Search, Suggestions, History, Settings, Reports & DB Backup/Restore", async () => {
    dialogQueue.save.push(backupDbPath);
    dialogQueue.open.push(backupDbPath);

    const ops = await exec(
      win,
      `(async () => {
        await window.api.addSearchSuggestion({ keyword: 'Calibration Step', category: 'Procedures', targetModuleId: null });
        await window.api.saveSearchHistory({ userId: 1, query: 'Calibration', filters: {} });
        const hist = await window.api.getSearchHistory(1);
        const adv = await window.api.searchAdvanced({ query: 'Calibration', category: 'ALL', manualId: ${createdManualId}, sortBy: 'title_asc' });
        await window.api.clearSearchHistory(1);
        await window.api.saveSettings({ idle_timeout_minutes: '30' });
        const settings = await window.api.getSettings();
        const report = await window.api.getConsolidatedReport({});
        const bkp = await window.api.createBackup();
        const rst = await window.api.restoreBackup();
        return { histLen: hist.length, advLen: adv.length, timeout: settings.idle_timeout_minutes, auditsLen: report.audits.length, bkp, rst };
      })()`
    );
    assert.ok(ops.histLen >= 1 && ops.advLen >= 1);
    assert.equal(ops.timeout, "30");
    assert.equal(ops.bkp.success, true, ops.bkp.message);
    assert.equal(ops.rst.success, true, ops.rst.message);
  });

  await test("8. UI End-to-End: Editor Jodit Fullsize/Scroll Regression, Hotspot Mapper & Viewer Navigation", async () => {
    const uiCheck = await exec(
      win,
      `(async () => {
        const clickBtn = (txt) => {
          const btns = Array.from(document.querySelectorAll('button'));
          const b = btns.find(el => el.innerText.trim().includes(txt));
          if (!b) throw new Error('Button not found: ' + txt);
          b.click();
          return b;
        };

        // Sign out and log back in as superadmin so AdminDashboard reloads freshly from SQLCipher
        clickBtn('Sign Out');
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('IETM SECURE PORTAL')) break;
        }
        const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const userInput = document.querySelector('input[placeholder*="superadmin"]');
        const passInput = document.querySelector('input[type="password"]');
        setVal.call(userInput, 'superadmin');
        userInput.dispatchEvent(new Event('input', { bubbles: true }));
        setVal.call(passInput, 'admin123');
        passInput.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('button[type="submit"]').click();
        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('Weapon Systems (OEM)')) break;
        }

        // Click "Weapon Systems (OEM)" tab
        clickBtn('Weapon Systems (OEM)');
        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('E2E Desktop Carbine Manual')) break;
        }

        // Open Editor via "Author Content" specifically on 'E2E Desktop Carbine Manual'
        const targetRow = Array.from(document.querySelectorAll('tr')).find(tr => tr.innerText.includes('E2E Desktop Carbine Manual'));
        const openEditorBtn = targetRow ? Array.from(targetRow.querySelectorAll('button')).find(b => b.innerText.includes('Author Content')) : null;
        if (!openEditorBtn) throw new Error('Author Content button not found; visible text: ' + document.body.innerText.slice(0, 600));
        openEditorBtn.click();

        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 150));
          if (document.body.innerText.includes('1.0 E2E Overview & Torque')) break;
        }

        // Select chapter 1.0 in tree
        const treeItems = Array.from(document.querySelectorAll('div, span, button')).filter(el => el.innerText && el.innerText.trim() === '1.0 E2E Overview & Torque');
        if (treeItems.length > 0) treeItems[treeItems.length - 1].click();

        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 150));
          if (document.querySelector('.jodit-workplace')) break;
        }

        const wp = document.querySelector('.jodit-workplace');
        const container = document.querySelector('.jodit-container');
        const handle = document.querySelector('.jodit-status-bar__handle');
        const handleStyle = handle ? getComputedStyle(handle).display : 'none';

        // Test scrollability before and after fullscreen toggle
        const wys = document.querySelector('.jodit-wysiwyg');
        const wysiwygLen = wys?.innerText?.length || 0;
        const wysH = wys?.clientHeight || 0;
        const wysSH = wys?.scrollHeight || 0;
        const wysOverflow = wys ? getComputedStyle(wys).overflowY : '';
        const wpChildOverflow = wp?.firstElementChild ? (wp.firstElementChild.className + ':' + wp.firstElementChild.clientHeight + '/' + wp.firstElementChild.scrollHeight + ':' + getComputedStyle(wp.firstElementChild).overflowY) : '';
        const initialHeight = wp ? wp.clientHeight : 0;
        const initialScrollHeight = wp ? wp.scrollHeight : 0;
        const fullBtn = Array.from(document.querySelectorAll('.jodit-toolbar-button button, .jodit-ui-button')).find(b => {
          const al = (b.getAttribute('aria-label') || b.getAttribute('title') || b.parentElement?.getAttribute('data-ref') || '').toLowerCase();
          return al.includes('fullsize') || al.includes('full size') || b.parentElement?.className?.includes('fullsize');
        });
        if (!fullBtn) throw new Error('Jodit fullsize button not found in toolbar');
        fullBtn.click();
        await new Promise(r => setTimeout(r, 150));
        const isFullscreenNow = container?.classList.contains('jodit_fullsize') || false;
        fullBtn.click();
        await new Promise(r => setTimeout(r, 200));

        const afterHeight = wp ? wp.clientHeight : 0;
        const afterScrollHeight = wp ? wp.scrollHeight : 0;
        const afterOverflowY = wp ? getComputedStyle(wp).overflowY : '';
        const afterWysH = wys ? wys.clientHeight : 0;
        const afterWysSH = wys ? wys.scrollHeight : 0;
        const afterWysOverflow = wys ? getComputedStyle(wys).overflowY : '';

        const scroller = (wp && wp.scrollHeight > wp.clientHeight) ? wp : wys;
        const scrollRange = scroller ? (scroller.scrollHeight - scroller.clientHeight) : 0;
        if (scroller && scrollRange > 0) {
          scroller.scrollTop = 120;
        }
        const scrolledTop = scroller ? scroller.scrollTop : 0;

        // Also click IPB module and inspect Hotspot Mapper tab
        const ipbItem = Array.from(document.querySelectorAll('div, span, button')).filter(el => el.innerText && el.innerText.trim() === '1.1 Interactive Receiver IPB');
        if (ipbItem.length > 0) ipbItem[ipbItem.length - 1].click();
        await new Promise(r => setTimeout(r, 200));

        let hotspotCanvasOk = false;
        const mapperBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Hotspot Mapper'));
        if (mapperBtn) {
          mapperBtn.click();
          await new Promise(r => setTimeout(r, 150));
          hotspotCanvasOk = document.body.innerText.includes('Barrel Pin') || document.body.innerText.includes('Spatial');
        }

        return {
          hasWorkplace: !!wp,
          hasContainer: !!container,
          handleStyle,
          wysiwygLen,
          wysH,
          wysSH,
          wysOverflow,
          wpChildOverflow,
          initialHeight,
          initialScrollHeight,
          isFullscreenNow,
          afterHeight,
          afterScrollHeight,
          afterOverflowY,
          afterWysH,
          afterWysSH,
          afterWysOverflow,
          scrollRange,
          scrolledTop,
          hotspotCanvasOk
        };
      })()`
    );

    assert.equal(uiCheck.hasWorkplace, true, "Jodit workplace should mount");
    assert.equal(uiCheck.handleStyle, "none", "Bottom-right corner resizer handle must remain hidden");
    assert.ok(uiCheck.initialHeight > 200, `Editor workplace must fill panel height (${uiCheck.initialHeight}px)`);
    assert.equal(uiCheck.isFullscreenNow, true, "Clicking fullsize toolbar button must enter fullscreen");
    assert.ok(uiCheck.afterHeight > 200, `Editor workplace must remain full size after fullscreen exit (${uiCheck.afterHeight}px)`);
    assert.ok(uiCheck.afterOverflowY === "auto" || uiCheck.afterWysOverflow === "auto", "Editor scroll container must remain scrollable ('auto') after fullscreen exit");
    assert.ok(uiCheck.scrolledTop > 0, `Editor must scroll vertically after fullscreen exit (afterWys=${uiCheck.afterWysH}/${uiCheck.afterWysSH}:${uiCheck.afterWysOverflow}, scrollTop=${uiCheck.scrolledTop}, scrollRange=${uiCheck.scrollRange})`);
    assert.equal(uiCheck.hotspotCanvasOk, true, "Hotspot Mapper tab should render saved hotspot pins");
  });

  await test("9. UI End-to-End: Sign Out button logs user cleanly back to Login Portal", async () => {
    const signedOutText = await exec(
      win,
      `(async () => {
        const signOutBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Sign Out'));
        signOutBtn.click();
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('IETM SECURE PORTAL')) return document.body.innerText;
        }
        return document.body.innerText;
      })()`
    );
    assert.ok(signedOutText.includes("IETM SECURE PORTAL"), "Sign Out must return UI to Login portal");
  });

  await test("10. UI End-to-End: Operator Login, Manual Viewer/IPB Navigation & Self-Service Password Update", async () => {
    const opFlow = await exec(
      win,
      `(async () => {
        const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const doLogin = async (u, p) => {
          const ui = document.querySelector('input[placeholder*="superadmin"]');
          const pi = document.querySelector('input[type="password"]');
          setVal.call(ui, u);
          ui.dispatchEvent(new Event('input', { bubbles: true }));
          setVal.call(pi, p);
          pi.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('button[type="submit"]').click();
          for (let i = 0; i < 40; i++) {
            await new Promise(r => setTimeout(r, 100));
            if (document.body.innerText.includes('Sign Out')) break;
          }
        };

        await doLogin('operator1', 'operator123');
        const dashText = document.body.innerText;

        // Open operator1's imported manual card
        const card = Array.from(document.querySelectorAll('div.cursor-pointer')).find(d => d.innerText && d.innerText.includes('Open IETM') && d.innerText.includes('E2E Desktop Carbine Manual'));
        if (!card) throw new Error('Imported manual card not found on operator1 dashboard');
        card.click();

        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 150));
          if (document.body.innerText.includes('1.0 E2E Overview & Torque')) break;
        }

        // Expand parent chapter node in sidebar TreeNode, then select child IPB node
        const chapNode = Array.from(document.querySelectorAll('span.truncate')).find(el => el.innerText && el.innerText.trim() === '1.0 E2E Overview & Torque');
        if (chapNode) chapNode.click();
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('1.1 Interactive Receiver IPB')) break;
        }
        const ipbNode = Array.from(document.querySelectorAll('span.truncate')).find(el => el.innerText && el.innerText.trim().startsWith('1.1 Interactive Receiver IPB'));
        if (ipbNode) ipbNode.click();
        await new Promise(r => setTimeout(r, 350));
        const viewerText = document.body.innerText;

        // Test Change Password modal from Layout header
        const pwBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Password');
        if (!pwBtn) throw new Error('Password button not found in header');
        pwBtn.click();
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('Update Account Password')) break;
        }

        const oldIn = document.querySelector('input[placeholder*="current password"]');
        const newIn = document.querySelector('input[placeholder*="Minimum 4 characters"]');
        const confIn = document.querySelector('input[placeholder*="Confirm new password"]');
        setVal.call(oldIn, 'operator123');
        oldIn.dispatchEvent(new Event('input', { bubbles: true }));
        setVal.call(newIn, 'OpChanged#2026');
        newIn.dispatchEvent(new Event('input', { bubbles: true }));
        setVal.call(confIn, 'OpChanged#2026');
        confIn.dispatchEvent(new Event('input', { bubbles: true }));

        const modalForm = confIn.closest('form');
        modalForm.querySelector('button[type="submit"]').click();
        await new Promise(r => setTimeout(r, 400));

        // Sign out and verify login with new password
        const signOutBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Sign Out'));
        signOutBtn.click();
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (document.body.innerText.includes('IETM SECURE PORTAL')) break;
        }

        await doLogin('operator1', 'OpChanged#2026');
        const reloginText = document.body.innerText;

        return {
          hasSiloCount: dashText.toLowerCase().includes('registered weapon systems (1)'),
          hasIpbTitle: viewerText.includes('1.1 Interactive Receiver IPB'),
          viewerPreview: viewerText.slice(0, 500),
          reloginSucceeded: reloginText.includes('Sign Out')
        };
      })()`
    );

    assert.equal(opFlow.hasSiloCount, true, "Operator dashboard must display exactly 1 imported manual");
    assert.equal(opFlow.hasIpbTitle, true, `ManualView must render selected IPB module. Preview: ${opFlow.viewerPreview}`);
    assert.equal(opFlow.reloginSucceeded, true, "Operator must successfully log in after UI password change");
  });

  assert.equal(runtimeErrors.length, 0, `Unexpected runtime errors: ${runtimeErrors.map((e) => e.message).join("; ")}`);

  logLine(`\n=========================================================`);
  logLine(`E2E SUMMARY: ${passed} passed, ${failed} failed`);
  logLine(`=========================================================`);

  cleanup();
  app.exit(failed > 0 ? 1 : 0);
}

runE2E().catch((err) => {
  logLine(`Fatal Electron E2E Runner Error: ${err?.stack || err}`, true);
  cleanup();
  app.exit(1);
});
