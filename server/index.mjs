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
const MAX_SESSIONS = 12;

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
  ensureInline: true,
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

function createEmptySession(conversationId = "") {
  return {
    status: "idle", // idle | predicting | ready | error | paused
    updatedAt: null,
    triggerId: null,
    conversationId,
    cwd: "",
    workspaceName: "",
    lastUserInput: "",
    model: DEFAULT_CONFIG.model,
    latencyMs: null,
    error: null,
    suggestions: [],
    lastTrigger: null,
  };
}

function loadStore() {
  const saved = readJsonSafe(paths.stateFile, null);
  if (saved && typeof saved === "object" && saved.sessions && typeof saved.sessions === "object") {
    return {
      latestConversationId: saved.latestConversationId || "",
      sessions: saved.sessions,
    };
  }
  // Migrate legacy single-session state.json seamlessly
  if (saved && typeof saved === "object" && Array.isArray(saved.suggestions)) {
    const cid = saved.conversationId || "default";
    return {
      latestConversationId: cid,
      sessions: {
        [cid]: {
          ...createEmptySession(cid),
          ...saved,
          workspaceName: saved.cwd ? path.basename(saved.cwd) : "",
        },
      },
    };
  }
  return {
    latestConversationId: "",
    sessions: {},
  };
}

let config = loadConfig();
let store = loadStore();
let lastProcessedTriggerId = null;
let lastProcessedInlineId = null;
const recentInlineByConv = new Map(); // convId -> timestamp ms
let isPredicting = false;
const pendingQueue = new Map(); // convId -> { trigger, hint }

const predictor = new WarmAgyPredictor({
  workerCwd: paths.workerCwd,
  log,
  maxTurnsBeforeRecycle: 15,
});

function pruneSessions() {
  const entries = Object.entries(store.sessions);
  if (entries.length <= MAX_SESSIONS) return;
  entries.sort((a, b) => {
    const ta = a[1]?.updatedAt ? Date.parse(a[1].updatedAt) : 0;
    const tb = b[1]?.updatedAt ? Date.parse(b[1].updatedAt) : 0;
    return tb - ta;
  });
  store.sessions = Object.fromEntries(entries.slice(0, MAX_SESSIONS));
}

function persistSession(convId, patch, { makeLatest = true } = {}) {
  const key = convId || "default";
  const prev = store.sessions[key] || createEmptySession(key);
  store.sessions[key] = {
    ...prev,
    ...patch,
    conversationId: key,
    updatedAt: new Date().toISOString(),
  };
  if (makeLatest) {
    store.latestConversationId = key;
  }
  pruneSessions();
  writeJsonAtomic(paths.stateFile, store);
}

function getSortedSessionSummaries() {
  return Object.values(store.sessions)
    .sort((a, b) => {
      const ta = a?.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b?.updatedAt ? Date.parse(b.updatedAt) : 0;
      return tb - ta;
    })
    .map((s) => ({
      conversationId: s.conversationId,
      workspaceName: s.workspaceName || (s.cwd ? path.basename(s.cwd) : ""),
      lastUserInput: s.lastUserInput || "",
      status: s.status,
      updatedAt: s.updatedAt,
      suggestionCount: Array.isArray(s.suggestions) ? s.suggestions.length : 0,
    }));
}

function sanitizeSessionForUi(session) {
  if (!session) return createEmptySession("");
  const { lastTrigger: _omit, ...rest } = session;
  return {
    ...rest,
    canRegenerate: Boolean(session.lastTrigger),
  };
}

function getSnapshot(requestedConvId = "") {
  const sessions = getSortedSessionSummaries();
  let selectedId = requestedConvId && store.sessions[requestedConvId]
    ? requestedConvId
    : store.latestConversationId && store.sessions[store.latestConversationId]
      ? store.latestConversationId
      : sessions[0]?.conversationId || "";

  const activeSession = selectedId ? store.sessions[selectedId] : createEmptySession("");
  return {
    state: sanitizeSessionForUi(activeSession),
    selectedConversationId: selectedId,
    latestConversationId: store.latestConversationId,
    sessions,
    config,
    worker: predictor.getStatus(),
    models: AVAILABLE_MODELS,
  };
}

async function runPredictionJob(trigger, { hint = "", makeLatest = true } = {}) {
  const convId = trigger.conversationId || "default";
  const workspaceName = trigger.workspaceName || (trigger.cwd ? path.basename(trigger.cwd) : "");

  if (!config.enabled && !hint) {
    persistSession(
      convId,
      {
        status: "paused",
        triggerId: trigger.id,
        cwd: trigger.cwd || "",
        workspaceName,
        lastUserInput: trigger.lastUserInput || "",
        lastTrigger: trigger,
      },
      { makeLatest }
    );
    return;
  }

  if (isPredicting) {
    // Queue latest trigger per conversation without dropping other conversations
    pendingQueue.set(convId, { trigger, hint, makeLatest });
    return;
  }

  isPredicting = true;
  lastProcessedTriggerId = trigger.id;

  persistSession(
    convId,
    {
      status: "predicting",
      triggerId: trigger.id,
      cwd: trigger.cwd || "",
      workspaceName,
      lastUserInput: trigger.lastUserInput || "",
      model: config.model,
      error: null,
      lastTrigger: trigger,
    },
    { makeLatest }
  );

  try {
    log(`Predicting for conv=${convId.slice(0, 8)} trigger=${trigger.id} model=${config.model}`);
    const result = await predictor.predict(trigger, {
      model: config.model,
      count: config.count,
      hint,
    });

    persistSession(
      convId,
      {
        status: "ready",
        triggerId: trigger.id,
        cwd: trigger.cwd || "",
        workspaceName,
        lastUserInput: trigger.lastUserInput || "",
        model: result.model,
        latencyMs: result.latencyMs,
        error: null,
        suggestions: result.suggestions,
        lastTrigger: trigger,
      },
      { makeLatest }
    );
    log(`Prediction ready for conv=${convId.slice(0, 8)} in ${result.latencyMs}ms (${result.suggestions.length} suggestions)`);
  } catch (err) {
    log(`Prediction error for conv=${convId.slice(0, 8)}: ${err.message}`);
    persistSession(
      convId,
      {
        status: "error",
        triggerId: trigger.id,
        model: config.model,
        error: err.message,
        lastTrigger: trigger,
      },
      { makeLatest }
    );
  } finally {
    isPredicting = false;
    const nextEntry = pendingQueue.entries().next();
    if (!nextEntry.done) {
      const [nextConvId, nextJob] = nextEntry.value;
      pendingQueue.delete(nextConvId);
      runPredictionJob(nextJob.trigger, { hint: nextJob.hint, makeLatest: nextJob.makeLatest });
    }
  }
}

const IS_INTERNAL_WORKER = process.env.AGY_NEXTWORD_INTERNAL === "1";

function checkInlineEventFile() {
  if (IS_INTERNAL_WORKER) return;
  const ev = readJsonSafe(paths.inlineEventFile, null);
  if (!ev || !ev.id || ev.id === lastProcessedInlineId) return;
  lastProcessedInlineId = ev.id;

  const convId = ev.conversationId || "default";
  recentInlineByConv.set(convId, Date.now());
  persistSession(convId, {
    status: "ready",
    cwd: ev.cwd || "",
    workspaceName: ev.workspaceName || (ev.cwd ? path.basename(ev.cwd) : ""),
    lastUserInput: ev.lastUserInput || "",
    model: "inline",
    latencyMs: 0,
    error: null,
    suggestions: ev.suggestion ? [ev.suggestion] : [],
  });
}

function checkTriggerFile() {
  if (IS_INTERNAL_WORKER) return;
  checkInlineEventFile();

  const trigger = readJsonSafe(paths.triggerFile, null);
  if (!trigger || !trigger.id) return;
  if (trigger.id === lastProcessedTriggerId) return;
  const convId = trigger.conversationId || "default";
  if (pendingQueue.get(convId)?.trigger?.id === trigger.id) return;

  // Skip duplicate background prediction if THIS SAME conversation just emitted an inline pill < 12s ago
  const lastInlineAt = recentInlineByConv.get(convId) || 0;
  if (Date.now() - lastInlineAt < 12000) {
    lastProcessedTriggerId = trigger.id;
    // Still save lastTrigger so user can click "重测" on this session later
    persistSession(convId, { lastTrigger: trigger }, { makeLatest: false });
    return;
  }

  runPredictionJob(trigger);
}

// Watch plugin data dir + lightweight fallback poll for macOS rename reliability
let fsWatcher = null;
if (!IS_INTERNAL_WORKER) {
  try {
    fsWatcher = fs.watch(paths.dataDir, (_, filename) => {
      if (!filename || filename === "trigger.json" || filename === "inline-event.json") {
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
  version: "0.2.0",
});

// 1. Side-pane UI Resource
server.registerResource(
  "Next Prompt UI",
  APP_URI,
  {
    description: "Interactive side pane displaying per-conversation predicted next prompts with one-click send.",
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

// 1b. Compact Inline UI Resource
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

// 2a. Inline single-prompt suggestion tool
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
        .describe("Short 2-4 character tag summarizing the intent (e.g. '跑测试', '调样式')."),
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

    // Note: PostInvocation hook will immediately write inline-event.json with exact conversationId.
    // Only fall back to updating latestConversationId if no PostInvocation event arrives (e.g. offline tests).
    if (IS_INTERNAL_WORKER || !store.latestConversationId) {
      persistSession(store.latestConversationId || "default", {
        status: "ready",
        model: "inline",
        latencyMs: 0,
        error: null,
        suggestions: [suggestion],
      });
    }

    return {
      content: [{ type: "text", text: `Suggested next prompt rendered inline: ${prompt}` }],
      structuredContent: suggestion,
    };
  }
);

// 2b. Side-pane entrypoint tool
server.registerTool(
  "open_nextword",
  {
    title: "Next Prompt",
    description:
      "Open the Next Prompt Predictor side pane showing automatically predicted follow-up prompts per conversation.",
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
        ? `Next Prompt Predictor ready (${count} suggestion, ${snapshot.sessions.length} tracked sessions).`
        : `Next Prompt Predictor side pane opened (status: ${snapshot.state.status}, model: ${snapshot.config.model}).`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snapshot,
    };
  }
);

// 3. App-only tool: poll state (supports selecting/pinning a specific conversationId)
server.registerTool(
  "nextword_get_state",
  {
    title: "Get Next Prompt State",
    description: "Returns predicted next prompt state for the selected or latest conversation.",
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    checkTriggerFile();
    const snapshot = getSnapshot(args?.conversationId || "");
    return {
      content: [{ type: "text", text: JSON.stringify({ status: snapshot.state.status }) }],
      structuredContent: snapshot,
    };
  }
);

// 4. App-only tool: update predictor config
server.registerTool(
  "nextword_update_config",
  {
    title: "Update Next Prompt Config",
    description: "Update the background prediction model, suggestion count, pause state, or guaranteed inline mode.",
    inputSchema: {
      model: z.string().optional(),
      count: z.number().int().min(1).max(3).optional(),
      enabled: z.boolean().optional(),
      ensureInline: z.boolean().optional(),
      conversationId: z.string().optional(),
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
      ...(typeof args.ensureInline === "boolean" ? { ensureInline: args.ensureInline } : {}),
    };
    saveConfig(config);

    if (config.enabled && (config.model !== prevModel || predictor.getStatus().status === "cold")) {
      predictor.ensureWarm(config.model).catch((err) => {
        log(`Re-warm on config update failed: ${err.message}`);
      });
    }

    const snapshot = getSnapshot(args?.conversationId || "");
    return {
      content: [{ type: "text", text: `Updated config: model=${config.model}, enabled=${config.enabled}, ensureInline=${config.ensureInline}` }],
      structuredContent: snapshot,
    };
  }
);

// 5. App-only tool: regenerate predictions for the selected (or latest) conversation
server.registerTool(
  "nextword_regenerate",
  {
    title: "Regenerate Next Prompts",
    description: "Re-runs next-prompt prediction on the selected or latest conversation turn.",
    inputSchema: {
      conversationId: z.string().optional(),
      hint: z.string().max(200).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const requestedId = args?.conversationId || store.latestConversationId;
    const targetSession = requestedId ? store.sessions[requestedId] : null;
    const baseTrigger = targetSession?.lastTrigger || readJsonSafe(paths.triggerFile, null);

    if (!baseTrigger) {
      return {
        content: [{ type: "text", text: "No completed turn captured yet for this conversation." }],
        structuredContent: getSnapshot(requestedId),
      };
    }

    const regenTrigger = {
      ...baseTrigger,
      id: `regen-${Date.now()}`,
    };
    runPredictionJob(regenTrigger, {
      hint: args.hint || "",
      makeLatest: !args?.conversationId,
    });

    return {
      content: [{ type: "text", text: "Regenerating prediction..." }],
      structuredContent: getSnapshot(requestedId),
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
