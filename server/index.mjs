import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getPluginPaths, readJsonSafe, resolveDataDir, writeJsonAtomic } from "../lib/paths.mjs";
import { AVAILABLE_MODELS, WarmAgyPredictor } from "./predictor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const APP_URI = "ui://nextword/app.html";
const INLINE_URI = "ui://nextword/inline.html";

function parseDataDirArg() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
  }
  return undefined;
}

const dataDir = resolveDataDir(parseDataDirArg());
const paths = getPluginPaths(dataDir);

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(paths.logFile, line, "utf8");
  } catch {
    // ignore log errors
  }
  process.stderr.write(`[agy-nextword] ${msg}\n`);
}

const DEFAULT_CONFIG = {
  model: "gemini-helium-low",
  count: 1,
  enabled: true,
};

function loadConfig() {
  const saved = readJsonSafe(paths.configFile, {});
  return {
    ...DEFAULT_CONFIG,
    ...(saved && typeof saved === "object" ? saved : {}),
  };
}

function saveConfig(cfg) {
  writeJsonAtomic(paths.configFile, cfg);
}

const DEFAULT_STATE = {
  status: "idle", // idle | predicting | ready | error | paused
  updatedAt: null,
  triggerId: null,
  conversationId: "",
  cwd: "",
  lastUserInput: "",
  model: DEFAULT_CONFIG.model,
  latencyMs: null,
  error: null,
  suggestions: [],
};

function loadState() {
  const saved = readJsonSafe(paths.stateFile, {});
  return {
    ...DEFAULT_STATE,
    ...(saved && typeof saved === "object" ? saved : {}),
  };
}

let config = loadConfig();
let state = loadState();
let lastProcessedTriggerId = state.triggerId || null;
let lastInlineSyncAt = 0;
let isPredicting = false;
let pendingRequest = null; // { trigger, hint }

const predictor = new WarmAgyPredictor({
  workerCwd: paths.workerCwd,
  log,
  maxTurnsBeforeRecycle: 15,
});

function persistState(patch) {
  state = {
    ...state,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(paths.stateFile, state);
}

function getSnapshot() {
  return {
    state,
    config,
    worker: predictor.getStatus(),
    models: AVAILABLE_MODELS,
  };
}

async function runPredictionJob(trigger, { hint = "" } = {}) {
  if (!config.enabled && !hint) {
    persistState({
      status: "paused",
      triggerId: trigger.id,
      conversationId: trigger.conversationId || "",
      lastUserInput: trigger.lastUserInput || "",
    });
    return;
  }

  if (isPredicting) {
    pendingRequest = { trigger, hint };
    return;
  }

  isPredicting = true;
  lastProcessedTriggerId = trigger.id;

  persistState({
    status: "predicting",
    triggerId: trigger.id,
    conversationId: trigger.conversationId || "",
    cwd: trigger.cwd || "",
    lastUserInput: trigger.lastUserInput || "",
    model: config.model,
    error: null,
  });

  try {
    log(`Predicting for trigger=${trigger.id} model=${config.model}`);
    const result = await predictor.predict(trigger, {
      model: config.model,
      count: config.count,
      hint,
    });

    persistState({
      status: "ready",
      triggerId: trigger.id,
      conversationId: trigger.conversationId || "",
      cwd: trigger.cwd || "",
      lastUserInput: trigger.lastUserInput || "",
      model: result.model,
      latencyMs: result.latencyMs,
      error: null,
      suggestions: result.suggestions,
    });
    log(`Prediction ready in ${result.latencyMs}ms (${result.suggestions.length} suggestions)`);
  } catch (err) {
    log(`Prediction error: ${err.message}`);
    persistState({
      status: "error",
      triggerId: trigger.id,
      model: config.model,
      error: err.message,
    });
  } finally {
    isPredicting = false;
    if (pendingRequest) {
      const next = pendingRequest;
      pendingRequest = null;
      runPredictionJob(next.trigger, { hint: next.hint });
    }
  }
}

const IS_INTERNAL_WORKER = process.env.AGY_NEXTWORD_INTERNAL === "1";

function checkTriggerFile() {
  if (IS_INTERNAL_WORKER) return;
  const trigger = readJsonSafe(paths.triggerFile, null);
  if (!trigger || !trigger.id) return;
  if (trigger.id === lastProcessedTriggerId) return;
  if (pendingRequest?.trigger?.id === trigger.id) return;
  // If suggest_next_prompt already supplied a fresh inline suggestion within the last 10s, skip redundant background prediction.
  if (Date.now() - lastInlineSyncAt < 10000) {
    lastProcessedTriggerId = trigger.id;
    return;
  }
  runPredictionJob(trigger);
}

// Watch plugin data dir + lightweight fallback poll for macOS rename reliability
let fsWatcher = null;
if (!IS_INTERNAL_WORKER) {
  try {
    fsWatcher = fs.watch(paths.dataDir, (_, filename) => {
      if (!filename || filename === "trigger.json") {
        checkTriggerFile();
      }
    });
  } catch (err) {
    log(`fs.watch fallback only: ${err.message}`);
  }
}

const pollTimer = IS_INTERNAL_WORKER ? null : setInterval(checkTriggerFile, 600);
if (pollTimer) pollTimer.unref();

// Pre-warm the background agy worker shortly after startup so first turn is fast
if (!IS_INTERNAL_WORKER) {
  setTimeout(() => {
    if (config.enabled) {
      predictor.ensureWarm(config.model).catch((err) => {
        log(`Initial pre-warm failed (will retry on trigger): ${err.message}`);
      });
    }
    checkTriggerFile();
  }, 600).unref();
}

function loadHtmlBundle(envVar, fileName) {
  const htmlPath = process.env[envVar] || path.join(PLUGIN_ROOT, "dist", fileName);
  if (!fs.existsSync(htmlPath)) {
    return `<!DOCTYPE html><html><body><p>UI bundle missing at ${htmlPath}. Run <code>npm run build</code>.</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, "utf8");
}

const server = new McpServer({
  name: "agy-nextword",
  version: "0.1.0",
});

// 1. Side-pane UI Resource
server.registerResource(
  "Next Prompt UI",
  APP_URI,
  {
    description: "Interactive side pane displaying predicted next prompt with one-click send.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: loadHtmlBundle("AGY_NEXTWORD_APP_HTML", "app.html"),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

// 1b. Compact Inline UI Resource (renders right below assistant reply, above input box)
server.registerResource(
  "Next Prompt Inline Pill",
  INLINE_URI,
  {
    description: "Compact single-row inline pill bar showing 1 predicted next prompt with one-click send.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
      "com.google.antigravity/ui": {
        scrollable: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: INLINE_URI,
        mimeType: "text/html;profile=mcp-app",
        text: loadHtmlBundle("AGY_NEXTWORD_INLINE_HTML", "inline.html"),
        _meta: {
          ui: {
            prefersBorder: false,
          },
          "com.google.antigravity/ui": {
            scrollable: false,
          },
        },
      },
    ],
  })
);

// 2a. Inline single-prompt suggestion tool (renders 1 clickable pill directly at bottom of reply)
server.registerTool(
  "suggest_next_prompt",
  {
    title: "Next Prompt",
    description:
      "Render a single compact one-click predicted next user prompt inline at the bottom of the conversation reply.",
    inputSchema: {
      prompt: z
        .string()
        .min(1)
        .max(300)
        .describe("The single most likely, concise next prompt the user will send (matching the user's language)."),
      label: z
        .string()
        .max(16)
        .optional()
        .describe("Short 2-5 character tag summarizing the intent (e.g. '继续优化', '运行测试')."),
    },
    _meta: {
      ui: {
        resourceUri: INLINE_URI,
      },
    },
  },
  async (args) => {
    const prompt = String(args.prompt || "").trim();
    const label = String(args.label || "下一句").trim().slice(0, 16) || "下一句";
    const suggestion = {
      id: `inline-${Date.now()}`,
      label,
      prompt,
    };

    lastInlineSyncAt = Date.now();
    persistState({
      status: "ready",
      model: "inline",
      latencyMs: 0,
      error: null,
      suggestions: [suggestion],
    });

    return {
      content: [{ type: "text", text: `Suggested next prompt rendered inline: ${prompt}` }],
      structuredContent: suggestion,
    };
  }
);

// 2. Side-pane entrypoint tool (model + app + aux_pane "+" menu)
server.registerTool(
  "open_nextword",
  {
    title: "Next Prompt",
    description:
      "Open the Next Prompt Predictor side pane showing automatically predicted follow-up prompts after each turn.",
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          {
            type: "aux_pane",
            title: "Next Prompt",
          },
        ],
      },
    },
  },
  async () => {
    checkTriggerFile();
    const snapshot = getSnapshot();
    const count = snapshot.state.suggestions?.length || 0;
    const summary =
      count > 0
        ? `Next Prompt Predictor ready (${count} suggestions from ${snapshot.config.model}).`
        : `Next Prompt Predictor side pane opened (status: ${snapshot.state.status}, model: ${snapshot.config.model}).`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snapshot,
    };
  }
);

// 3. App-only tool: poll current prediction state
server.registerTool(
  "nextword_get_state",
  {
    title: "Get Next Prompt State",
    description: "Returns the latest predicted next prompts and worker status.",
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async () => {
    checkTriggerFile();
    const snapshot = getSnapshot();
    return {
      content: [{ type: "text", text: JSON.stringify({ status: snapshot.state.status }) }],
      structuredContent: snapshot,
    };
  }
);

// 4. App-only tool: update predictor config (model, count, enabled)
server.registerTool(
  "nextword_update_config",
  {
    title: "Update Next Prompt Config",
    description: "Update the background prediction model, suggestion count, or pause state.",
    inputSchema: {
      model: z.string().optional(),
      count: z.number().int().min(1).max(3).optional(),
      enabled: z.boolean().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const prevModel = config.model;
    config = {
      ...config,
      ...(args.model ? { model: args.model } : {}),
      ...(typeof args.count === "number" ? { count: args.count } : {}),
      ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
    };
    saveConfig(config);

    if (!config.enabled) {
      persistState({ status: "paused" });
    } else {
      if (state.status === "paused") {
        persistState({ status: state.suggestions.length > 0 ? "ready" : "idle" });
      }
      if (config.model !== prevModel || predictor.getStatus().status === "cold") {
        predictor.ensureWarm(config.model).catch((err) => {
          log(`Re-warm on config update failed: ${err.message}`);
        });
      }
    }

    const snapshot = getSnapshot();
    return {
      content: [{ type: "text", text: `Updated config: model=${config.model}, enabled=${config.enabled}` }],
      structuredContent: snapshot,
    };
  }
);

// 5. App-only tool: regenerate predictions for the latest turn
server.registerTool(
  "nextword_regenerate",
  {
    title: "Regenerate Next Prompts",
    description: "Re-runs next-prompt prediction on the latest conversation turn.",
    inputSchema: {
      hint: z.string().max(200).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const trigger = readJsonSafe(paths.triggerFile, null);
    if (!trigger) {
      return {
        content: [{ type: "text", text: "No completed turn captured yet." }],
        structuredContent: getSnapshot(),
      };
    }

    const regenTrigger = {
      ...trigger,
      id: `regen-${Date.now()}`,
    };
    runPredictionJob(regenTrigger, { hint: args.hint || "" });

    return {
      content: [{ type: "text", text: "Regenerating predictions..." }],
      structuredContent: getSnapshot(),
    };
  }
);

// Graceful shutdown
function cleanup() {
  if (pollTimer) clearInterval(pollTimer);
  if (fsWatcher) {
    try {
      fsWatcher.close();
    } catch {
      // ignore
    }
  }
  predictor.dispose();
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
process.stdin.on("close", () => {
  cleanup();
});

const transport = new StdioServerTransport();
await server.connect(transport);
log(`MCP server started (dataDir=${dataDir})`);
