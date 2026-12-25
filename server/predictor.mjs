import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { findAgyBinary } from "../lib/paths.mjs";

export const AVAILABLE_MODELS = [
  { id: "gemini-helium-low", label: "Helium (Low)", tag: "推荐 · 极速" },
  { id: "gemini-helium-medium", label: "Helium (Med)", tag: "均衡" },
  { id: "gemini-4-hydrogen-low", label: "Hydrogen (Low)", tag: "轻量" },
  { id: "gemini-4-neon-low", label: "Neon (Low)", tag: "高洞察" },
  { id: "gemini-4-neon-high", label: "Neon (High)", tag: "深度(较慢)" },
];

function buildPredictionPrompt(trigger, { count = 1, hint = "" } = {}) {
  const turns = Array.isArray(trigger.recentTurns) ? trigger.recentTurns : [];
  const transcriptBlock =
    turns.length > 0
      ? turns
          .map((t) => `[${t.role === "user" ? "User" : "Assistant"}]: ${t.text}`)
          .join("\n\n")
      : `[User]: ${trigger.lastUserInput || ""}`;

  const toolsNote =
    Array.isArray(trigger.toolsUsedInLastTurn) && trigger.toolsUsedInLastTurn.length > 0
      ? `\nRecent tools used in last turn: ${trigger.toolsUsedInLastTurn.slice(0, 8).join(", ")}`
      : "";

  const cwdNote = trigger.cwd ? `\nWorkspace: ${trigger.cwd}` : "";
  const hintNote = hint ? `\nUser preference/angle for regeneration: ${hint}` : "";

  const countInstruction =
    count === 1
      ? "Predict ONLY the SINGLE most likely, highest-value next prompt the user will send right after the latest assistant reply (suggestions array MUST have length 1)."
      : `Predict exactly ${count} concrete, natural next prompts the user is most likely to send right after the latest assistant reply.`;

  return [
    "Ignore any earlier requests in this session. Do NOT call any tools. Output ONLY raw valid JSON (no markdown code fences, no extra text).",
    countInstruction,
    "Rules:",
    "- Match the exact language and casual tone used by the user (e.g., Chinese if user wrote Chinese, English if English).",
    "- Keep it very short, direct, and natural: ideally 8-18 Chinese characters (max 22) or 4-12 English words. Express ONE single clear intent (never pack two 'or / 或者' options into one sentence, never generic filler like 'continue' or 'thanks').",
    '- JSON schema: {"suggestions":[{"label":"2-4 chars short tag","prompt":"short natural user prompt"}]}',
    cwdNote,
    toolsNote,
    hintNote,
    "",
    "Conversation:",
    transcriptBlock,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

function parseSuggestionsJson(rawText, expectedCount = 1) {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("Empty model response");
  }
  let cleaned = rawText.trim();
  // Strip markdown fences if present
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  // Extract outermost JSON object
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`No JSON object found in response: ${cleaned.slice(0, 120)}`);
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || !Array.isArray(parsed.suggestions)) {
    throw new Error("Missing suggestions array in JSON");
  }

  const items = parsed.suggestions
    .filter((s) => s && typeof s.prompt === "string" && s.prompt.trim().length > 0)
    .slice(0, Math.max(1, Math.min(5, expectedCount)))
    .map((s, idx) => ({
      id: `s-${Date.now()}-${idx}`,
      label: typeof s.label === "string" && s.label.trim() ? s.label.trim().slice(0, 24) : `建议 ${idx + 1}`,
      prompt: s.prompt.trim(),
    }));

  if (items.length === 0) {
    throw new Error("Model returned 0 valid suggestions");
  }
  return items;
}

export class WarmAgyPredictor {
  constructor({ workerCwd, log = () => {}, maxTurnsBeforeRecycle = 15 } = {}) {
    this.workerCwd = workerCwd;
    this.log = log;
    this.maxTurnsBeforeRecycle = maxTurnsBeforeRecycle;
    this.agyBin = findAgyBinary();

    this.proc = null;
    this.rl = null;
    this.activeModel = null;
    this.turnCount = 0;
    this.status = "cold"; // cold | booting | warm | busy | error
    this.lastError = null;
    this.bootPromise = null;
    this.pendingResolver = null;
    this.disposed = false;
  }

  getStatus() {
    return {
      status: this.status,
      model: this.activeModel,
      turnCount: this.turnCount,
      lastError: this.lastError,
      agyBin: this.agyBin,
    };
  }

  killWorker() {
    this.bootPromise = null;
    if (this.pendingResolver) {
      const rej = this.pendingResolver.reject;
      this.pendingResolver = null;
      rej(new Error("Worker restarted"));
    }
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.stdin?.end();
      } catch {
        // ignore
      }
      try {
        p.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.turnCount = 0;
    if (!this.disposed) {
      this.status = "cold";
    }
  }

  dispose() {
    this.disposed = true;
    this.killWorker();
  }

  async ensureWarm(model) {
    if (this.disposed) throw new Error("Predictor disposed");

    // If running with a different model, recycle cleanly.
    if (this.proc && this.activeModel !== model) {
      this.log(`Switching warm worker model: ${this.activeModel} -> ${model}`);
      this.killWorker();
    }

    if (this.proc && (this.status === "warm" || this.status === "busy")) {
      return;
    }

    if (this.bootPromise) {
      return this.bootPromise;
    }

    fs.mkdirSync(this.workerCwd, { recursive: true });
    this.activeModel = model;
    this.status = "booting";
    this.lastError = null;

    this.bootPromise = new Promise((resolve, reject) => {
      if (process.env.AGY_NEXTWORD_INTERNAL === "1") {
        reject(new Error("Refusing to spawn nested agy worker inside internal worker"));
        return;
      }
      const args = [
        "--model",
        model,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
      ];

      this.log(`Spawning warm agy worker: ${this.agyBin} ${args.join(" ")}`);
      const child = spawn(this.agyBin, args, {
        cwd: this.workerCwd,
        env: {
          ...process.env,
          AGY_NEXTWORD_INTERNAL: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      this.proc = child;
      this.turnCount = 0;

      let initResolved = false;
      let stderrBuf = "";

      const bootTimer = setTimeout(() => {
        if (!initResolved) {
          initResolved = true;
          this.status = "error";
          this.lastError = "Warm worker boot timed out (20s)";
          this.killWorker();
          reject(new Error(this.lastError));
        }
      }, 20000);

      child.stderr.on("data", (chunk) => {
        stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-1200);
      });

      child.on("error", (err) => {
        clearTimeout(bootTimer);
        this.lastError = `Failed to spawn agy: ${err.message}`;
        this.status = "error";
        this.proc = null;
        this.bootPromise = null;
        if (!initResolved) {
          initResolved = true;
          reject(new Error(this.lastError));
        }
        if (this.pendingResolver) {
          const rej = this.pendingResolver.reject;
          this.pendingResolver = null;
          rej(new Error(this.lastError));
        }
      });

      child.on("exit", (code, signal) => {
        clearTimeout(bootTimer);
        const msg = stderrBuf.trim() || `agy worker exited (code=${code}, signal=${signal})`;
        if (this.proc === child) {
          this.proc = null;
          this.bootPromise = null;
          if (!this.disposed) {
            this.status = initResolved ? "cold" : "error";
            if (!initResolved) this.lastError = msg;
          }
        }
        if (!initResolved) {
          initResolved = true;
          reject(new Error(msg));
        }
        if (this.pendingResolver) {
          const rej = this.pendingResolver.reject;
          this.pendingResolver = null;
          rej(new Error(msg));
        }
      });

      const rl = readline.createInterface({ input: child.stdout });
      this.rl = rl;

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          return;
        }

        if (obj.event === "init" && !initResolved) {
          clearTimeout(bootTimer);
          initResolved = true;
          this.status = "warm";
          this.bootPromise = null;
          this.log(`Warm agy worker ready (model=${model}, conv=${obj.conversation_id})`);
          resolve();
          return;
        }

        if (obj.event === "result" && this.pendingResolver) {
          const res = this.pendingResolver.resolve;
          this.pendingResolver = null;
          res(obj.result || obj);
        }
      });
    });

    return this.bootPromise;
  }

  async predict(trigger, { model = "gemini-helium-low", count = 1, hint = "" } = {}) {
    const attempt = async () => {
      await this.ensureWarm(model);
      if (!this.proc || !this.proc.stdin.writable) {
        throw new Error("agy worker stdin not writable");
      }

      const prompt = buildPredictionPrompt(trigger, { count, hint });
      const payload = JSON.stringify({
        event: "user",
        message: { content: prompt },
      });

      this.status = "busy";
      const t0 = Date.now();

      const result = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (this.pendingResolver) {
            this.pendingResolver = null;
            this.killWorker();
            reject(new Error("Prediction timed out (45s)"));
          }
        }, 45000);

        this.pendingResolver = {
          resolve: (val) => {
            clearTimeout(timeout);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timeout);
            reject(err);
          },
        };

        this.proc.stdin.write(payload + "\n");
      });

      const latencyMs = Date.now() - t0;
      this.status = "warm";
      this.turnCount += 1;

      if (result.status && result.status !== "SUCCESS") {
        throw new Error(result.error || `agy returned status ${result.status}`);
      }

      const suggestions = parseSuggestionsJson(result.response, count);

      // Recycle in background after N turns so warm history never bloats
      if (this.turnCount >= this.maxTurnsBeforeRecycle && !this.disposed) {
        this.log(`Recycling warm worker after ${this.turnCount} turns`);
        setImmediate(() => {
          if (!this.disposed && this.status === "warm") {
            this.killWorker();
            this.ensureWarm(model).catch((err) => this.log(`Background re-warm failed: ${err.message}`));
          }
        });
      }

      return {
        suggestions,
        latencyMs,
        model,
        usage: result.usage || null,
      };
    };

    try {
      return await attempt();
    } catch (firstErr) {
      this.log(`First prediction attempt failed (${firstErr.message}); retrying with fresh worker...`);
      this.killWorker();
      return await attempt();
    }
  }
}
