import { getPluginPaths, resolveDataDir, writeJsonAtomic } from "../lib/paths.mjs";
import { extractRecentTurns } from "../lib/transcript.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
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

  // Only predict after normal turn completion.
  const reason = payload.terminationReason || "";
  if (reason && reason !== "NO_TOOL_CALL") {
    process.stdout.write("{}\n");
    return;
  }

  try {
    const dataDir = resolveDataDir();
    const paths = getPluginPaths(dataDir);
    const { turns, toolsUsedInLastTurn } = extractRecentTurns(payload.transcriptPath, {
      maxTurns: 4,
      maxTotalChars: 3600,
    });

    const lastUserInput =
      payload.lastUserInput ||
      [...turns].reverse().find((t) => t.role === "user")?.text ||
      "";

    // Only write trigger if we actually have conversation context.
    if (turns.length > 0 || lastUserInput) {
      const trigger = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        conversationId: payload.conversationId || "",
        cwd: payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "") || "",
        lastUserInput: String(lastUserInput).slice(0, 500),
        transcriptPath: payload.transcriptPath || "",
        toolsUsedInLastTurn,
        recentTurns: turns,
      };
      writeJsonAtomic(paths.triggerFile, trigger);
    }
  } catch {
    // Always fail open and never block Antigravity's Stop hook.
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
