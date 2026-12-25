import fs from "node:fs";

function cleanUserContent(raw) {
  if (!raw || typeof raw !== "string") return "";
  // Extract <USER_REQUEST>...</USER_REQUEST> when present.
  const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  let text = reqMatch ? reqMatch[1] : raw;
  // Strip any leftover metadata/system XML wrappers.
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .trim();
  return text;
}

function truncateText(text, maxChars) {
  if (!text) return "";
  const clean = text.replace(/\s+\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  // Keep start and tail so the model sees both the opening intent and final conclusion/question.
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = maxChars - headLen - 15;
  return `${clean.slice(0, headLen)}\n...[omitted]...\n${clean.slice(-tailLen)}`;
}

/**
 * Parses Antigravity's transcript.jsonl into compact recent user/assistant turns.
 */
export function extractRecentTurns(transcriptPath, { maxTurns = 4, maxTotalChars = 3600 } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { turns: [], toolsUsedInLastTurn: [] };
  }

  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { turns: [], toolsUsedInLastTurn: [] };
  }

  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const messages = [];
  let currentTurnTools = [];

  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }

    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
      const text = cleanUserContent(step.content);
      if (text) {
        currentTurnTools = [];
        messages.push({ role: "user", text });
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL") {
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc?.name) currentTurnTools.push(tc.name);
        }
      }
      if (typeof step.content === "string" && step.content.trim().length > 0) {
        messages.push({
          role: "assistant",
          text: step.content.trim(),
          tools: [...new Set(currentTurnTools)],
        });
      }
    }
  }

  // Keep the most recent N*2 messages (up to maxTurns user+assistant pairs).
  const sliced = messages.slice(-(maxTurns * 2));
  const lastAssistant = [...sliced].reverse().find((m) => m.role === "assistant");
  const toolsUsedInLastTurn = lastAssistant?.tools || [];

  // Budget characters more generously toward the latest turn.
  const n = sliced.length;
  const formatted = sliced.map((m, idx) => {
    const isRecent = idx >= n - 2;
    const perMsgBudget = isRecent
      ? Math.floor(maxTotalChars * 0.38)
      : Math.max(220, Math.floor((maxTotalChars * 0.24) / Math.max(1, n - 2)));
    return {
      role: m.role,
      text: truncateText(m.text, perMsgBudget),
    };
  });

  return { turns: formatted, toolsUsedInLastTurn };
}
