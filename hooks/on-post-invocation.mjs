import fs from "node:fs";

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

function shouldTerminateAfterInlineSuggestion(transcriptPath, initialNumSteps) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;

  let lines;
  try {
    lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
  } catch {
    return false;
  }

  const minStep = typeof initialNumSteps === "number" ? initialNumSteps : 0;
  // Find the latest PLANNER_RESPONSE in this invocation
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (typeof step.step_index === "number" && step.step_index < minStep) {
      break;
    }
    if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL") {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const hasSuggest = toolCalls.some(isSuggestToolCall);
      const onlySafeTools = toolCalls.length > 0 && toolCalls.every(isAllowedCompanionTool);
      const hasVisibleAnswer = typeof step.content === "string" && step.content.trim().length > 0;
      return hasSuggest && onlySafeTools && hasVisibleAnswer;
    }
  }
  return false;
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

  if (shouldTerminateAfterInlineSuggestion(payload.transcriptPath, payload.initialNumSteps)) {
    process.stdout.write(JSON.stringify({ terminationBehavior: "terminate" }) + "\n");
    return;
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
