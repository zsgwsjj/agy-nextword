import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// 1. Validate JSON manifests & shell scripts
for (const file of ["plugin.json", "hooks.json", "mcp_config.json", "package.json"]) {
  const full = path.join(root, file);
  const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
  assert.ok(parsed && typeof parsed === "object", `${file} must be a JSON object`);
}
for (const sh of ["install.sh", "bin/run-hook.sh", "bin/run-post-invocation.sh", "bin/run-server.sh"]) {
  const res = spawnSync("bash", ["-n", path.join(root, sh)], { encoding: "utf8" });
  assert.equal(res.status, 0, `Syntax error in ${sh}: ${res.stderr}`);
}
console.log("PASS 1: JSON manifests and shell script syntax verified");

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nextword-ci-"));

try {
  // 2. Verify Stop hook (recursion guard, terminationReason filter, transcript extraction)
  const mockTranscript = path.join(tmpDataDir, "transcript.jsonl");
  fs.writeFileSync(
    mockTranscript,
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n帮我加个 CI 构建检查\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "write_file" }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "已经加上了 GitHub Actions CI 配置。",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 2a. Internal recursion guard
  const rSkip = spawnSync(path.join(root, "bin/run-hook.sh"), [], {
    input: JSON.stringify({ conversationId: "c0", transcriptPath: mockTranscript, terminationReason: "NO_TOOL_CALL" }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir, AGY_NEXTWORD_INTERNAL: "1" },
    encoding: "utf8",
  });
  assert.equal(rSkip.status, 0);
  assert.equal(rSkip.stdout.trim(), "{}");
  assert.equal(fs.existsSync(path.join(tmpDataDir, "trigger.json")), false);

  // 2b. Non-NO_TOOL_CALL ignored
  const rCanceled = spawnSync(path.join(root, "bin/run-hook.sh"), [], {
    input: JSON.stringify({ conversationId: "c1", transcriptPath: mockTranscript, terminationReason: "USER_CANCELED" }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  assert.equal(rCanceled.status, 0);
  assert.equal(fs.existsSync(path.join(tmpDataDir, "trigger.json")), false);

  // 2c. Normal NO_TOOL_CALL writes trigger.json
  const rOk = spawnSync(path.join(root, "bin/run-hook.sh"), [], {
    input: JSON.stringify({
      conversationId: "c2",
      cwd: root,
      transcriptPath: mockTranscript,
      terminationReason: "NO_TOOL_CALL",
    }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  assert.equal(rOk.status, 0, rOk.stderr);
  assert.equal(rOk.stdout.trim(), "{}");
  const trigger = JSON.parse(fs.readFileSync(path.join(tmpDataDir, "trigger.json"), "utf8"));
  assert.equal(trigger.conversationId, "c2");
  assert.equal(trigger.recentTurns.length, 2);
  assert.equal(trigger.recentTurns[0].text, "帮我加个 CI 构建检查");
  console.log("PASS 2: Stop hook guards and transcript parser verified");

  // 3. Verify PostInvocation hook
  const tTerminate = path.join(tmpDataDir, "post-ok.jsonl");
  fs.writeFileSync(
    tTerminate,
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: "完整回复正文",
      tool_calls: [{ name: "call_mcp_tool", args: { ToolName: "\"suggest_next_prompt\"" } }],
    }) + "\n"
  );
  const p1 = spawnSync(path.join(root, "bin/run-post-invocation.sh"), [], {
    input: JSON.stringify({ transcriptPath: tTerminate, initialNumSteps: 5 }),
    encoding: "utf8",
  });
  assert.equal(p1.status, 0);
  assert.deepEqual(JSON.parse(p1.stdout), { terminationBehavior: "terminate" });

  const tKeep = path.join(tmpDataDir, "post-no-text.jsonl");
  fs.writeFileSync(
    tKeep,
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "call_mcp_tool", args: { ToolName: "\"suggest_next_prompt\"" } }],
    }) + "\n"
  );
  const p2 = spawnSync(path.join(root, "bin/run-post-invocation.sh"), [], {
    input: JSON.stringify({ transcriptPath: tKeep, initialNumSteps: 5 }),
    encoding: "utf8",
  });
  assert.equal(p2.status, 0);
  assert.deepEqual(JSON.parse(p2.stdout), {});
  console.log("PASS 3: PostInvocation hook termination rules verified");

  // 4. Verify MCP Server stdio RPC, UI bundles, and tool round-trips (offline mode via AGY_NEXTWORD_INTERNAL=1)
  const server = spawn(path.join(root, "bin/run-server.sh"), [`--data-dir=${tmpDataDir}`], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGY_NEXTWORD_INTERNAL: "1" },
  });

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
      // ignore
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, 10000);
      waiters.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const initRes = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "ci-test", version: "0.1.0" },
    });
    assert.equal(initRes.result.serverInfo.name, "agy-nextword");
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const toolsRes = await rpc("tools/list");
    const tools = toolsRes.result.tools;
    const openTool = tools.find((t) => t.name === "open_nextword");
    const inlineTool = tools.find((t) => t.name === "suggest_next_prompt");
    assert.equal(openTool?._meta?.ui?.resourceUri, "ui://nextword/app.html");
    assert.equal(openTool?._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0]?.type, "aux_pane");
    assert.equal(inlineTool?._meta?.ui?.resourceUri, "ui://nextword/inline.html");

    for (const uri of ["ui://nextword/app.html", "ui://nextword/inline.html"]) {
      const res = await rpc("resources/read", { uri });
      const content = res.result.contents[0];
      assert.equal(content.mimeType, "text/html;profile=mcp-app");
      assert.ok(content.text.includes("<!DOCTYPE html>"));
      assert.ok(content.text.length > 2000 && content.text.length < 10 * 1024 * 1024);
    }

    const suggestRes = await rpc("tools/call", {
      name: "suggest_next_prompt",
      arguments: { label: "看流水线", prompt: "打开 Actions 看看这次 CI 跑绿了没" },
    });
    assert.equal(suggestRes.result.structuredContent.prompt, "打开 Actions 看看这次 CI 跑绿了没");

    const stateRes = await rpc("tools/call", { name: "nextword_get_state", arguments: {} });
    assert.equal(stateRes.result.structuredContent.state.suggestions.length, 1);
    assert.equal(stateRes.result.structuredContent.state.suggestions[0].label, "看流水线");
    console.log("PASS 4: MCP server RPC, UI resources, and inline state sync verified");
  } finally {
    server.kill("SIGTERM");
  }
} finally {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
