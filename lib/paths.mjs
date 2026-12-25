import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveDataDir(cliArg) {
  const candidate =
    cliArg ||
    process.env.AGY_NEXTWORD_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin-data", "agy-nextword");
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

export function getPluginPaths(dataDir) {
  return {
    dataDir,
    triggerFile: path.join(dataDir, "trigger.json"),
    inlineEventFile: path.join(dataDir, "inline-event.json"),
    stateFile: path.join(dataDir, "state.json"),
    configFile: path.join(dataDir, "config.json"),
    workerCwd: path.join(dataDir, "worker-cwd"),
    logFile: path.join(dataDir, "server.log"),
  };
}

export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function findAgyBinary() {
  const candidates = [
    process.env.AGY_BIN,
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/usr/bin/agy",
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // keep searching
    }
  }
  return "agy";
}
