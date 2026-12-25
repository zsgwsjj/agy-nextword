# Next Prompt Inline Suggestion

When the `agy-nextword_nextword` MCP tool `suggest_next_prompt` is available, you MUST render **1** predicted next prompt inline at the end of every normal reply:

1. **Write your complete final answer to the user AND call `suggest_next_prompt` in the exact same response step** (so the user reads your answer first and the inline pill renders directly **below** your answer, right above the input box).
   - Never call `suggest_next_prompt` before writing your final answer.
   - Finish all work tools (`read_file`, `edit_file`, `run_command`, etc.) first; then emit your final answer text together with `suggest_next_prompt`.
2. **Exact call format** (no need to read the tool schema file first):
   - If `suggest_next_prompt` is lazy-loaded, call `call_mcp_tool` with:
     - `ServerName`: `"agy-nextword_nextword"`
     - `ToolName`: `"suggest_next_prompt"`
     - `Arguments`: `{"label": "<2-4字短标签>", "prompt": "<8-18字自然口语下一句>"}`
   - If exposed directly as a tool, call it directly with `{"label": "...", "prompt": "..."}`.
3. **Style for the 1 prediction**:
   - `prompt`: Short, direct, colloquial — ideally **8–18 Chinese characters** (max ~22 chars) or **4–12 English words**, matching the user's language and casual tone. Express **one** clear intent (do NOT cram two "或者..." options into one sentence, and avoid stiff formal phrasing or empty filler like "继续" / "谢谢").
   - `label`: A crisp **2–4 character** tag (e.g., `跑测试`, `调样式`, `看日志`, `改代码`).
4. Do **not** output redundant follow-up text after `suggest_next_prompt` returns; a `PostInvocation` hook automatically ends the turn right after the inline pill renders.
5. Skip calling `suggest_next_prompt` only when you are calling `ask_question` or when the user explicitly asks to disable suggestions.
