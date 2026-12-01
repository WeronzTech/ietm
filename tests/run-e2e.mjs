import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import electronPath from "electron";
import process from "node:process";

const logFile = path.join(os.tmpdir(), `ietm_e2e_out_${Date.now()}.log`);
const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "1", IETM_E2E_LOG: logFile };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, ["--no-sandbox", "--disable-gpu", "--enable-logging", "tests/electron-e2e.mjs"], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});

child.stdout?.on("data", (d) => process.stdout.write(d));
child.stderr?.on("data", (d) => process.stderr.write(d));

child.on("exit", (code) => {
  if (fs.existsSync(logFile)) {
    const content = fs.readFileSync(logFile, "utf8");
    if (content) process.stdout.write(content);
    try { fs.rmSync(logFile, { force: true }); } catch (e) {}
  }
  process.exit(code ?? 1);
});
