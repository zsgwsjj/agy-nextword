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
  // 2. Verify Stop hook (recursion guard, ensureInline continue fallback + loop guard, trigger write)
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

  // 2b. First NO_TOOL_CALL without suggest_next_prompt asks model once to emit inline pill
  const rContinue = spawnSync(path.join(root, "bin/run-hook.sh"), [], {
    input: JSON.stringify({
      conversationId: "c2",
      cwd: root,
      transcriptPath: mockTranscript,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  assert.equal(rContinue.status, 0, rContinue.stderr);
  const contJson = JSON.parse(rContinue.stdout);
  assert.equal(contJson.decision, "continue");

  // 2c. Second call on same turn does NOT loop; writes trigger.json cleanly
  const rOk = spawnSync(path.join(root, "bin/run-hook.sh"), [], {
    input: JSON.stringify({
      conversationId: "c2",
      cwd: root,
      transcriptPath: mockTranscript,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: true,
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
  console.log("PASS 2: Stop hook inline fallback, anti-loop guard, and transcript parser verified");

  // 3. Verify PostInvocation hook (both same-step text AND continuation step after prior turn text)
  const tTerminate = path.join(tmpDataDir, "post-ok.jsonl");
  fs.writeFileSync(
    tTerminate,
    [
      JSON.stringify({ step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>hi</USER_REQUEST>" }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "完整回复正文",
        tool_calls: [{ name: "call_mcp_tool", args: { ToolName: "\"suggest_next_prompt\"", Arguments: JSON.stringify({ label: "跑测试", prompt: "顺便跑下测试看看" }) } }],
      }),
    ].join("\n") + "\n"
  );
  const p1 = spawnSync(path.join(root, "bin/run-post-invocation.sh"), [], {
    input: JSON.stringify({
      conversationId: "conv-A",
      cwd: "/tmp/proj-a",
      lastUserInput: "测试会话 A",
      transcriptPath: tTerminate,
      initialNumSteps: 5,
    }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  assert.equal(p1.status, 0);
  assert.deepEqual(JSON.parse(p1.stdout), { terminationBehavior: "terminate" });
  const inlineEv = JSON.parse(fs.readFileSync(path.join(tmpDataDir, "inline-event.json"), "utf8"));
  assert.equal(inlineEv.conversationId, "conv-A");
  assert.equal(inlineEv.suggestion.label, "跑测试");

  // 3b. Continuation case: step 5 had answer text, step 6 only called suggest_next_prompt -> STILL terminates cleanly!
  const tContinuation = path.join(tmpDataDir, "post-cont.jsonl");
  fs.writeFileSync(
    tContinuation,
    [
      JSON.stringify({ step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>hi</USER_REQUEST>" }),
      JSON.stringify({ step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: "先回了正文" }),
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "call_mcp_tool", args: { ToolName: "\"suggest_next_prompt\"", Arguments: JSON.stringify({ label: "查日志", prompt: "看下日志" }) } }],
      }),
    ].join("\n") + "\n"
  );
  const pCont = spawnSync(path.join(root, "bin/run-post-invocation.sh"), [], {
    input: JSON.stringify({ transcriptPath: tContinuation, initialNumSteps: 6 }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  assert.equal(pCont.status, 0);
  assert.deepEqual(JSON.parse(pCont.stdout), { terminationBehavior: "terminate" });

  // 3c. No answer text anywhere in turn -> does NOT terminate prematurely
  const tKeep = path.join(tmpDataDir, "post-no-text.jsonl");
  fs.writeFileSync(
    tKeep,
    [
      JSON.stringify({ step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>hi</USER_REQUEST>" }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "call_mcp_tool", args: { ToolName: "\"suggest_next_prompt\"" } }],
      }),
    ].join("\n") + "\n"
  );
  const p2 = spawnSync(path.join(root, "bin/run-post-invocation.sh"), [], {
    input: JSON.stringify({ transcriptPath: tKeep, initialNumSteps: 5 }),
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
    encoding: "utf8",
  });
  assert.equal(p2.status, 0);
  assert.deepEqual(JSON.parse(p2.stdout), {});
  console.log("PASS 3: PostInvocation hook termination & per-conversation inline sync verified");

  // 4. Verify MCP Server multi-conversation isolation & UI bundles
  // Pre-seed two distinct sessions in state.json to verify isolation & selection
  fs.writeFileSync(
    path.join(tmpDataDir, "state.json"),
    JSON.stringify({
      latestConversationId: "conv-B",
      sessions: {
        "conv-A": {
          status: "ready",
          updatedAt: "2026-12-25T02:37:30Z",
          conversationId: "conv-A",
          workspaceName: "jj_wow",
          lastUserInput: "咱们的圣骑士、防护是不是可以用图标",
          model: "inline",
          latencyMs: 0,
          suggestions: [{ id: "a1", label: "开写代码", prompt: "这套防骑图标挺好，直接开始改代码吧" }],
        },
        "conv-B": {
          status: "ready",
          updatedAt: "2026-12-25T03:19:12Z",
          conversationId: "conv-B",
          workspaceName: "simc",
          lastUserInput: "直接改武器战这几个点，跑SimC配对验证一下",
          model: "gemini-helium-low",
          latencyMs: 5200,
          suggestions: [{ id: "b1", label: "查恶魔术", prompt: "顺便也看看恶魔术循环有啥能优化的" }],
        },
      },
    })
  );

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
      clientInfo: { name: "ci-test", version: "0.2.0" },
    });
    assert.equal(initRes.result.serverInfo.name, "agy-nextword");
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    for (const uri of ["ui://nextword/app.html", "ui://nextword/inline.html"]) {
      const res = await rpc("resources/read", { uri });
      const content = res.result.contents[0];
      assert.equal(content.mimeType, "text/html;profile=mcp-app");
      assert.ok(content.text.includes("<!DOCTYPE html>"));
    }

    // Default returns latest (conv-B), while requesting conv-A returns conv-A cleanly without cross-talk
    const latestSnap = (await rpc("tools/call", { name: "nextword_get_state", arguments: {} })).result.structuredContent;
    assert.equal(latestSnap.selectedConversationId, "conv-B");
    assert.equal(latestSnap.sessions.length, 2);

    const convASnap = (await rpc("tools/call", { name: "nextword_get_state", arguments: { conversationId: "conv-A" } })).result.structuredContent;
    assert.equal(convASnap.selectedConversationId, "conv-A");
    assert.equal(convASnap.state.workspaceName, "jj_wow");
    assert.equal(convASnap.state.suggestions[0].label, "开写代码");

    console.log("PASS 4: MCP server multi-conversation isolation & UI bundles verified");
  } finally {
    server.kill("SIGTERM");
  }
} finally {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
