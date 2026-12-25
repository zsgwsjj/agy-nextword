# Next Prompt Inline Suggestion

When the `agy-nextword_nextword` MCP tool `suggest_next_prompt` is available:

1. **Always write your complete final answer to the user AND call `suggest_next_prompt` in the exact same response step** (so the user reads your answer first and the inline pill renders directly **below** your answer, right above the input box).
   - Never call `suggest_next_prompt` before writing your final answer.
   - Never call other work tools in the same step as `suggest_next_prompt` — finish all file reads/edits/commands first, then emit your final answer text together with `suggest_next_prompt`.
2. Call `suggest_next_prompt` **once** with **1** single, ultra-natural next prompt:
   - `prompt`: Keep it **short, direct, and colloquial** — ideally **8–18 Chinese characters** (max ~22 chars) or **4–12 English words**, matching the exact language and casual tone the user used. Express **one** clear intent (do NOT cram two "或者..." options into one sentence, and avoid stiff formal phrasing or empty filler like "继续" / "谢谢").
   - `label`: A crisp **2–4 character** tag (e.g., `跑测试`, `调样式`, `看日志`, `提 PR`).
3. Do **not** output any redundant follow-up text after `suggest_next_prompt` returns; a `PostInvocation` hook will cleanly finish the turn right after the inline pill renders.
4. Skip calling `suggest_next_prompt` only when you are asking the user an explicit multiple-choice question via `ask_question` or when the user explicitly asks to disable suggestions.
