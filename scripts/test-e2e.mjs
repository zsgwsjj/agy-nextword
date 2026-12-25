import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nextword-e2e-"));
console.log("Using temp data dir:", tmpDataDir);

// Create a realistic mock transcript.jsonl matching Antigravity's real format
const mockTranscript = path.join(tmpDataDir, "transcript.jsonl");
fs.writeFileSync(
  mockTranscript,
  [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\n帮我用 Node.js 写一个 Antigravity 插件，每轮对话后用 Gemini Helium 预测下一句提示词。\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "write_file" }, { name: "run_command" }],
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "已经完成了 agy-nextword 插件的 Stop Hook、常驻 Helium Low 预测引擎和侧边栏 MCP App，并且打包好了 dist/app.html。",
    }),
  ].join("\n") + "\n",
  "utf8"
);

// 1. Test anti-recursion guard
{
  const res = spawnSync(path.join(root, "bin", "run-hook.sh"), [], {
    input: JSON.stringify({
      conversationId: "conv-skip",
      transcriptPath: mockTranscript,
      terminationReason: "NO_TOOL_CALL",
    }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir, AGY_NEXTWORD_INTERNAL: "1" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), "{}");
  assert.equal(fs.existsSync(path.join(tmpDataDir, "trigger.json")), false);
  console.log("PASS 1: Anti-recursion guard skipped internal hook");
}

// 2. Test normal Stop hook execution & latency (with ensureInline=false so it writes trigger.json directly)
{
  fs.writeFileSync(path.join(tmpDataDir, "config.json"), JSON.stringify({ ensureInline: false }), "utf8");
  const t0 = Date.now();
  const res = spawnSync(path.join(root, "bin", "run-hook.sh"), [], {
    input: JSON.stringify({
      conversationId: "conv-test-1",
      cwd: root,
      transcriptPath: mockTranscript,
      lastUserInput: "帮我用 Node.js 写一个 Antigravity 插件",
      terminationReason: "NO_TOOL_CALL",
    }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  const dt = Date.now() - t0;
  assert.equal(res.status, 0, `Hook failed: ${res.stderr}`);
  assert.equal(res.stdout.trim(), "{}");
  const trigger = JSON.parse(fs.readFileSync(path.join(tmpDataDir, "trigger.json"), "utf8"));
  assert.equal(trigger.conversationId, "conv-test-1");
  assert.equal(trigger.recentTurns.length, 2);
  assert.deepEqual(trigger.toolsUsedInLastTurn, ["write_file", "run_command"]);
  console.log(`PASS 2: Stop hook wrote trigger.json in ${dt}ms`);
}

// 3. Test MCP Server stdio JSON-RPC + live Helium Low prediction
const server = spawn(path.join(root, "bin", "run-server.sh"), [`--data-dir=${tmpDataDir}`], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env },
});

server.stderr.on("data", (d) => process.stderr.write(`  [server] ${d}`));

const rl = readline.createInterface({ input: server.stdout });
let nextId = 1;
const waiters = new Map();

rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (msg.id && waiters.has(msg.id)) {
      const { resolve } = waiters.get(msg.id);
      waiters.delete(msg.id);
      resolve(msg);
    }
  } catch {
    // ignore non-json
  }
});

function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, 15000);
    waiters.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
    });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  const initRes = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "e2e-test", version: "0.1.0" },
  });
  assert.equal(initRes.result.serverInfo.name, "agy-nextword");
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const toolsRes = await rpc("tools/list");
  const toolNames = toolsRes.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes("open_nextword"));
  assert.ok(toolNames.includes("suggest_next_prompt"));
  assert.ok(toolNames.includes("nextword_get_state"));
  const openTool = toolsRes.result.tools.find((t) => t.name === "open_nextword");
  assert.equal(openTool._meta?.ui?.resourceUri, "ui://nextword/app.html");
  assert.equal(openTool._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0]?.type, "aux_pane");
  const inlineTool = toolsRes.result.tools.find((t) => t.name === "suggest_next_prompt");
  assert.equal(inlineTool._meta?.ui?.resourceUri, "ui://nextword/inline.html");
  console.log("PASS 3: MCP tools & inline/aux_pane metadata verified:", toolNames.join(", "));

  const resRead = await rpc("resources/read", { uri: "ui://nextword/app.html" });
  const content = resRead.result.contents[0];
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  assert.ok(content.text.includes("<!DOCTYPE html>"));
  assert.ok(content.text.length > 2000 && content.text.length < 10 * 1024 * 1024);

  const inlineRead = await rpc("resources/read", { uri: "ui://nextword/inline.html" });
  const inlineContent = inlineRead.result.contents[0];
  assert.equal(inlineContent.mimeType, "text/html;profile=mcp-app");
  assert.ok(inlineContent.text.includes("<!DOCTYPE html>"));
  console.log(
    `PASS 4: Side-pane (${(content.text.length / 1024).toFixed(1)} KiB) & Inline (${(inlineContent.text.length / 1024).toFixed(1)} KiB) UI resources loaded`
  );

  // Poll until live background prediction finishes (default count = 1)
  console.log("Waiting for live Gemini Helium (Low) single-prompt prediction...");
  let snap = null;
  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    const stateRes = await rpc("tools/call", { name: "nextword_get_state", arguments: {} });
    snap = stateRes.result.structuredContent;
    if (snap?.state?.status === "ready" || snap?.state?.status === "error") {
      break;
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  assert.ok(snap, "No state snapshot received");
  assert.equal(snap.state.status, "ready", `Expected ready, got ${snap.state.status}: ${snap.state.error}`);
  assert.equal(snap.state.suggestions.length, 1);
  console.log(`PASS 5: Live background prediction succeeded in ${snap.state.latencyMs}ms (model=${snap.state.model}):`);
  for (const s of snap.state.suggestions) {
    console.log(`  - [${s.label}] ${s.prompt}`);
  }

  // Verify inline tool call works and syncs state
  const inlineCall = await rpc("tools/call", {
    name: "suggest_next_prompt",
    arguments: { label: "立即试用", prompt: "打开内联预测条看看点击发送的效果" },
  });
  assert.equal(inlineCall.result.structuredContent.prompt, "打开内联预测条看看点击发送的效果");
  console.log("PASS 6: suggest_next_prompt inline tool call verified");
} finally {
  server.kill("SIGTERM");
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
