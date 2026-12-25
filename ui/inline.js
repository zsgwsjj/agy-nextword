import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Next Prompt Inline", version: "0.1.0" }, {});

let item = { label: "下一句", prompt: "" };
let capabilities = { message: false, updateModelContext: false };
let isEditing = false;
let editText = "";
let isSending = false;
let isSent = false;
let statusTip = "";

const root = document.getElementById("root");

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  statusTip = "已复制";
  render();
  setTimeout(() => {
    statusTip = "";
    render();
  }, 1500);
}

async function sendText(text) {
  const clean = (text || "").trim();
  if (!clean || isSending) return;
  if (!capabilities.message) {
    await copyText(clean);
    return;
  }

  isSending = true;
  isEditing = false;
  render();

  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: clean }],
    });
    if (!res?.isError) {
      isSent = true;
      item = { ...item, prompt: clean };
    }
  } catch {
    // keep button clickable on error
  } finally {
    isSending = false;
    render();
  }
}

function render() {
  if (!root) return;
  if (!item.prompt) {
    root.innerHTML = `<div class="wrap"><div class="pill-bar"><span class="pill-tag">↳ 下一句</span><span class="pill-text" style="opacity:0.6">正在生成预测...</span></div></div>`;
    return;
  }

  if (isEditing) {
    root.innerHTML = `
      <div class="wrap">
        <div class="edit-panel">
          <textarea class="edit-input" id="edit-ta">${escapeHtml(editText)}</textarea>
          <div class="edit-actions">
            <span class="hint">⌘/Ctrl + Enter 发送</span>
            <button class="btn" id="btn-cancel">取消</button>
            <button class="btn btn-send" id="btn-send-edit" ${isSending ? "disabled" : ""}>发送</button>
          </div>
        </div>
      </div>`;

    const ta = document.getElementById("edit-ta");
    if (ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.oninput = (e) => {
        editText = e.target.value;
      };
      ta.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          sendText(ta.value);
        } else if (e.key === "Escape") {
          isEditing = false;
          render();
        }
      };
    }
    const cancelBtn = document.getElementById("btn-cancel");
    if (cancelBtn) cancelBtn.onclick = () => { isEditing = false; render(); };
    const sendBtn = document.getElementById("btn-send-edit");
    if (sendBtn) sendBtn.onclick = () => sendText(ta ? ta.value : editText);
    return;
  }

  root.innerHTML = `
    <div class="wrap">
      <div class="pill-bar${isSent ? " sent" : ""}">
        <div class="pill-main" id="pill-main" title="${capabilities.message ? "点击直接发送" : "点击复制"}">
          <span class="pill-icon">↵</span>
          <span class="pill-tag">${escapeHtml(item.label || "下一句")}</span>
          <p class="pill-text">${escapeHtml(item.prompt)}</p>
        </div>
        <div class="pill-actions">
          <button class="btn btn-ghost" id="btn-edit" title="微调后再发">编辑</button>
          <button class="btn btn-ghost" id="btn-copy" title="复制到剪贴板">${statusTip || "复制"}</button>
          <button class="btn btn-send" id="btn-send" ${isSending ? "disabled" : ""}>
            ${isSent ? "已发送 ✓" : isSending ? "发送中" : capabilities.message ? "发送" : "复制"}
          </button>
        </div>
      </div>
    </div>`;

  const mainEl = document.getElementById("pill-main");
  if (mainEl) mainEl.onclick = () => sendText(item.prompt);
  const sendEl = document.getElementById("btn-send");
  if (sendEl) sendEl.onclick = (e) => { e.stopPropagation(); sendText(item.prompt); };
  const editEl = document.getElementById("btn-edit");
  if (editEl) {
    editEl.onclick = (e) => {
      e.stopPropagation();
      isEditing = true;
      editText = item.prompt;
      render();
    };
  }
  const copyEl = document.getElementById("btn-copy");
  if (copyEl) copyEl.onclick = (e) => { e.stopPropagation(); copyText(item.prompt); };
}

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.prompt) {
    item = {
      label: args.label || "下一句",
      prompt: String(args.prompt).trim(),
    };
    render();
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc?.prompt) {
    item = {
      label: sc.label || "下一句",
      prompt: String(sc.prompt).trim(),
    };
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function init() {
  render();
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute("data-theme", ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    const caps = app.getHostCapabilities();
    capabilities = {
      message: Boolean(caps?.message),
      updateModelContext: Boolean(caps?.updateModelContext),
    };
    render();
  } catch {
    // ignore
  }
}

init();
