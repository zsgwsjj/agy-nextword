import fs from "node:fs";
import path from "node:path";
import { getPluginPaths, readJsonSafe, resolveDataDir, writeJsonAtomic } from "../lib/paths.mjs";
import { extractRecentTurns } from "../lib/transcript.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function isSuggestToolCall(tc) {
  if (!tc || typeof tc.name !== "string") return false;
  if (tc.name === "suggest_next_prompt" || tc.name.endsWith("_suggest_next_prompt")) {
    return true;
  }
  if (tc.name === "call_mcp_tool") {
    return String(tc.args?.ToolName || "").includes("suggest_next_prompt");
  }
  return false;
}

function analyzeLatestTurn(transcriptPath) {
  const info = {
    lastUserStepIndex: -1,
    hasAssistantAnswer: false,
    calledSuggest: false,
    calledAskQuestion: false,
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return info;

  let lines;
  try {
    lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
  } catch {
    return info;
  }

  const steps = [];
  for (const line of lines) {
    try {
      steps.push(JSON.parse(line));
    } catch {
      // ignore
    }
  }

  let startIdx = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === "USER_INPUT" && steps[i].source === "USER_EXPLICIT") {
      startIdx = i + 1;
      info.lastUserStepIndex = typeof steps[i].step_index === "number" ? steps[i].step_index : i;
      break;
    }
  }

  for (let i = startIdx; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL") {
      if (typeof step.content === "string" && step.content.trim().length > 0) {
        info.hasAssistantAnswer = true;
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (isSuggestToolCall(tc)) info.calledSuggest = true;
          if (tc?.name === "ask_question") info.calledAskQuestion = true;
        }
      }
    }
  }
  return info;
}

async function main() {
  // CRITICAL: prevent infinite recursion when our background agy worker finishes a turn.
  if (process.env.AGY_NEXTWORD_INTERNAL === "1") {
    process.stdout.write("{}\n");
    return;
  }

  const rawInput = await readStdin();
  let payload = {};
  try {
    payload = rawInput ? JSON.parse(rawInput) : {};
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  // Only act after normal turn completion.
  const reason = payload.terminationReason || "";
  if (reason && reason !== "NO_TOOL_CALL") {
    process.stdout.write("{}\n");
    return;
  }

  try {
    const dataDir = resolveDataDir();
    const paths = getPluginPaths(dataDir);
    const config = readJsonSafe(paths.configFile, { enabled: true, ensureInline: true });
    const ensureInline = config?.ensureInline !== false;
    const enabled = config?.enabled !== false;

    const turnInfo = analyzeLatestTurn(payload.transcriptPath);
    const convId = payload.conversationId || "";

    // 1. Guaranteed inline pill fallback: if the model forgot to call suggest_next_prompt
    //    on a normal completed turn, ask it once to emit ONLY the inline pill (zero extra prose).
    if (
      enabled &&
      ensureInline &&
      !payload.continuationActive &&
      turnInfo.hasAssistantAnswer &&
      !turnInfo.calledSuggest &&
      !turnInfo.calledAskQuestion &&
      turnInfo.lastUserStepIndex >= 0
    ) {
      const guardFile = path.join(dataDir, "continue-guard.json");
      const guard = readJsonSafe(guardFile, {});
      const guardKey = convId || payload.transcriptPath || "default";
      if (guard[guardKey] !== turnInfo.lastUserStepIndex) {
        guard[guardKey] = turnInfo.lastUserStepIndex;
        // Keep guard map compact
        const keys = Object.keys(guard);
        if (keys.length > 40) {
          for (const k of keys.slice(0, keys.length - 40)) delete guard[k];
        }
        writeJsonAtomic(guardFile, guard);

        process.stdout.write(
          JSON.stringify({
            decision: "continue",
            reason:
              'You finished answering without rendering the inline next-prompt pill. Do NOT repeat or add any prose — immediately call call_mcp_tool with ServerName="agy-nextword_nextword", ToolName="suggest_next_prompt", and Arguments={"label":"2-4字标签","prompt":"8-18字自然口语下一句"} once.',
          }) + "\n"
        );
        return;
      }
    }

    // 2. Also write per-conversation trigger for the background Helium side-pane predictor
    //    (skip if inline pill was already emitted in this turn; PostInvocation syncs it directly).
    if (!turnInfo.calledSuggest) {
      const { turns, toolsUsedInLastTurn } = extractRecentTurns(payload.transcriptPath, {
        maxTurns: 4,
        maxTotalChars: 3600,
      });

      const lastUserInput =
        payload.lastUserInput ||
        [...turns].reverse().find((t) => t.role === "user")?.text ||
        "";

      if (turns.length > 0 || lastUserInput) {
        const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "") || "";
        const trigger = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          timestamp: new Date().toISOString(),
          conversationId: convId,
          cwd,
          workspaceName: cwd ? path.basename(cwd) : "",
          lastUserInput: String(lastUserInput).slice(0, 500),
          transcriptPath: payload.transcriptPath || "",
          toolsUsedInLastTurn,
          recentTurns: turns,
        };
        writeJsonAtomic(paths.triggerFile, trigger);
      }
    }
  } catch {
    // Always fail open and never block Antigravity's Stop hook.
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
