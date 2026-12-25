import fs from "node:fs";
import path from "node:path";
import { getPluginPaths, readJsonSafe, resolveDataDir, writeJsonAtomic } from "../lib/paths.mjs";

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
    const toolName = String(tc.args?.ToolName || "");
    return toolName.includes("suggest_next_prompt");
  }
  return false;
}

function isAllowedCompanionTool(tc) {
  if (!tc || typeof tc.name !== "string") return false;
  return isSuggestToolCall(tc) || tc.name === "update_steps" || tc.name === "update_focus";
}

function parseSuggestArgs(tc) {
  try {
    if (tc.name === "call_mcp_tool") {
      const rawArgs = tc.args?.Arguments;
      const obj = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
      if (obj && typeof obj.prompt === "string" && obj.prompt.trim()) {
        return {
          label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 16) : "下一句",
          prompt: obj.prompt.trim(),
        };
      }
    } else if (tc.args) {
      const prompt = typeof tc.args.prompt === "string" ? tc.args.prompt.replace(/^"|"$/g, "").trim() : "";
      const label = typeof tc.args.label === "string" ? tc.args.label.replace(/^"|"$/g, "").trim() : "下一句";
      if (prompt) return { label: label.slice(0, 16) || "下一句", prompt };
    }
  } catch {
    // ignore
  }
  return null;
}

function inspectInvocation(transcriptPath, initialNumSteps) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { shouldTerminate: false, suggestItem: null };
  }

  let lines;
  try {
    lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
  } catch {
    return { shouldTerminate: false, suggestItem: null };
  }

  const steps = [];
  for (const line of lines) {
    try {
      steps.push(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }

  const minStep = typeof initialNumSteps === "number" ? initialNumSteps : 0;

  // Find last USER_INPUT index so we know whether THIS turn already emitted visible assistant text
  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === "USER_INPUT" && steps[i].source === "USER_EXPLICIT") {
      lastUserIdx = i;
      break;
    }
  }

  let turnAlreadyHasVisibleAnswer = false;
  for (let i = lastUserIdx + 1; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === "PLANNER_RESPONSE" && s.source === "MODEL" && typeof s.content === "string" && s.content.trim().length > 0) {
      turnAlreadyHasVisibleAnswer = true;
      break;
    }
  }

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (typeof step.step_index === "number" && step.step_index < minStep) {
      break;
    }
    if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL") {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const suggestTc = toolCalls.find(isSuggestToolCall);
      const hasSuggest = Boolean(suggestTc);
      const onlySafeTools = toolCalls.length > 0 && toolCalls.every(isAllowedCompanionTool);
      const hasVisibleAnswer = typeof step.content === "string" && step.content.trim().length > 0;
      const suggestItem = suggestTc ? parseSuggestArgs(suggestTc) : null;
      return {
        shouldTerminate: hasSuggest && onlySafeTools && (hasVisibleAnswer || turnAlreadyHasVisibleAnswer),
        suggestItem,
      };
    }
  }

  return { shouldTerminate: false, suggestItem: null };
}

function recordInlineEvent(payload, suggestItem) {
  try {
    const dataDir = resolveDataDir();
    const paths = getPluginPaths(dataDir);
    const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "") || "";
    const workspaceName = cwd ? path.basename(cwd) : "";
    const inlineEventFile = path.join(dataDir, "inline-event.json");
    const cfg = readJsonSafe(paths.configFile, {});
    writeJsonAtomic(inlineEventFile, {
      id: `inline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      conversationId: payload.conversationId || "",
      cwd,
      workspaceName,
      lastUserInput: String(payload.lastUserInput || "").slice(0, 500),
      model: cfg?.model || "inline",
      suggestion: {
        id: `inline-${Date.now()}`,
        label: suggestItem.label,
        prompt: suggestItem.prompt,
      },
    });
  } catch {
    // fail open
  }
}

async function main() {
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

  const { shouldTerminate, suggestItem } = inspectInvocation(
    payload.transcriptPath,
    payload.initialNumSteps
  );

  if (suggestItem) {
    recordInlineEvent(payload, suggestItem);
  }

  if (shouldTerminate) {
    process.stdout.write(JSON.stringify({ terminationBehavior: "terminate" }) + "\n");
    return;
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
