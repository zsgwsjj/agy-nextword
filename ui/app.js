import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Next Prompt Predictor", version: "0.1.0" }, {});

let snapshot = null;
let capabilities = { message: false, updateModelContext: false };
let pinnedConvId = null; // null = follow latest; string = stay locked to that conversation
let editingId = null;
let editingText = "";
let sendingId = null;
let sentId = null;
let pollInFlight = false;
let pollTimer = null;
let toastTimer = null;

const root = document.getElementById("root");
const toastEl = document.getElementById("toast");

function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("visible"), 2000);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatLatency(ms) {
  if (typeof ms !== "number" || Number.isNaN(ms)) return "";
  return `${(ms / 1000).toFixed(1)}s`;
}

function getStatusMeta(state, worker) {
  const status = state?.status || "idle";
  if (status === "predicting") {
    return { cls: "predicting", text: "预测中..." };
  }
  if (status === "paused") {
    return { cls: "paused", text: "已暂停" };
  }
  if (status === "error") {
    return { cls: "error", text: "预测失败" };
  }
  if (status === "ready") {
    const lat = formatLatency(state?.latencyMs);
    return { cls: "ready", text: lat ? `已就绪 · ${lat}` : "已就绪" };
  }
  if (worker?.status === "booting") {
    return { cls: "predicting", text: "预热中..." };
  }
  return { cls: "idle", text: "等待对话完成" };
}

function getWorkerLabel(worker) {
  if (!worker) return "";
  switch (worker.status) {
    case "warm":
      return `热进程就绪 (${worker.turnCount || 0}轮)`;
    case "busy":
      return "推理中";
    case "booting":
      return "引擎预热中...";
    case "error":
      return "引擎异常";
    default:
      return "待启动";
  }
}

async function sendPrompt(id, text) {
  const clean = (text || "").trim();
  if (!clean) return;
  if (!capabilities.message) {
    await copyPrompt(clean);
    showToast("当前视图不支持直接发送，已复制到剪贴板");
    return;
  }

  sendingId = id;
  editingId = null;
  render();

  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: clean }],
    });
    if (res?.isError) {
      showToast("发送被宿主拒绝，已保留内容");
    } else {
      sentId = id;
      showToast("已发送至当前会话");
      setTimeout(() => {
        if (sentId === id) {
          sentId = null;
          render();
        }
      }, 1800);
    }
  } catch (err) {
    showToast(`发送失败: ${err?.message || "未知错误"}`);
  } finally {
    sendingId = null;
    render();
  }
}

async function attachPrompt(label, text) {
  const clean = (text || "").trim();
  if (!clean || !capabilities.updateModelContext) return;
  try {
    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: clean,
          _meta: {
            "com.google.antigravity/ui": {
              label: `预测: ${label}`,
              description: clean,
            },
          },
        },
      ],
    });
    showToast("已附加到下条消息上下文");
  } catch (err) {
    showToast(`附加失败: ${err?.message || "未知错误"}`);
  }
}

async function copyPrompt(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("已复制到剪贴板");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast("已复制到剪贴板");
  }
}

async function updateConfig(patch) {
  try {
    const res = await app.callServerTool({
      name: "nextword_update_config",
      arguments: {
        ...patch,
        ...(pinnedConvId ? { conversationId: pinnedConvId } : {}),
      },
    });
    if (res?.structuredContent) {
      snapshot = res.structuredContent;
      render();
    }
  } catch (err) {
    showToast(`设置更新失败: ${err?.message || "未知错误"}`);
  }
}

async function regenerate() {
  try {
    const res = await app.callServerTool({
      name: "nextword_regenerate",
      arguments: pinnedConvId ? { conversationId: pinnedConvId } : {},
    });
    if (res?.structuredContent) {
      snapshot = res.structuredContent;
      render();
      schedulePoll(700);
    }
  } catch (err) {
    showToast(`重新生成失败: ${err?.message || "未知错误"}`);
  }
}

async function pollState() {
  if (pollInFlight || document.hidden) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: "nextword_get_state",
      arguments: pinnedConvId ? { conversationId: pinnedConvId } : {},
    });
    if (res?.structuredContent) {
      const prevJson = JSON.stringify({
        s: snapshot?.state,
        c: snapshot?.config,
        w: snapshot?.worker?.status,
        l: snapshot?.sessions,
        sel: snapshot?.selectedConversationId,
      });
      const nextSnap = res.structuredContent;
      const nextJson = JSON.stringify({
        s: nextSnap?.state,
        c: nextSnap?.config,
        w: nextSnap?.worker?.status,
        l: nextSnap?.sessions,
        sel: nextSnap?.selectedConversationId,
      });
      snapshot = nextSnap;
      // Avoid interrupting user while typing inside an inline edit box
      if (prevJson !== nextJson && !editingId) {
        render();
      }
    }
  } catch {
    // Ignore transient poll errors on teardown/reload
  } finally {
    pollInFlight = false;
    const fast =
      snapshot?.state?.status === "predicting" ||
      snapshot?.worker?.status === "booting";
    schedulePoll(fast ? 1000 : 2200);
  }
}

function schedulePoll(delayMs) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollState, delayMs);
}

function render() {
  if (!root) return;
  const state = snapshot?.state || {};
  const config = snapshot?.config || { model: "gemini-helium-low", enabled: true, ensureInline: true, count: 1 };
  const worker = snapshot?.worker || {};
  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  const activeConvId = snapshot?.selectedConversationId || state.conversationId || "";
  const models = snapshot?.models || [
    { id: "gemini-helium-low", label: "Helium (Low)", tag: "推荐" },
  ];
  const suggestions = Array.isArray(state.suggestions) ? state.suggestions : [];
  const statusMeta = getStatusMeta(state, worker);
  const isPredicting = state.status === "predicting";

  const modelOptions = models
    .map(
      (m) =>
        `<option value="${escapeHtml(m.id)}" ${m.id === config.model ? "selected" : ""}>${escapeHtml(m.label)}${m.tag ? ` · ${escapeHtml(m.tag)}` : ""}</option>`
    )
    .join("");

  const sessionOptions = sessions
    .map((s) => {
      const prefix = s.workspaceName ? `[${s.workspaceName}] ` : "";
      const preview = (s.lastUserInput || s.conversationId.slice(0, 8)).replace(/\s+/g, " ").slice(0, 26);
      const isSelected = s.conversationId === activeConvId;
      return `<option value="${escapeHtml(s.conversationId)}" ${isSelected ? "selected" : ""}>${escapeHtml(prefix + preview)}</option>`;
    })
    .join("");

  let contentHtml = "";

  if (state.status === "error" && state.error) {
    contentHtml += `<div class="error-box"><strong>预测出错：</strong>${escapeHtml(state.error)}</div>`;
  }

  if (isPredicting && suggestions.length === 0) {
    const skCount = Math.max(1, Number(config.count) || 1);
    const skeletons = Array.from({ length: skCount })
      .map(
        () =>
          `<div class="skeleton-card"><div class="skeleton-line short"></div><div class="skeleton-line full"></div><div class="skeleton-line mid"></div></div>`
      )
      .join("");
    contentHtml += `<div class="cards">${skeletons}</div>`;
  } else if (suggestions.length > 0) {
    contentHtml += `<div class="cards" style="${isPredicting ? "opacity:0.62" : ""}">`;
    suggestions.forEach((item, idx) => {
      const isEditing = editingId === item.id;
      const isSending = sendingId === item.id;
      const isSent = sentId === item.id;
      const cardClass = `card${isSending ? " sending" : ""}${isSent ? " sent" : ""}`;

      if (isEditing) {
        contentHtml += `
          <div class="${cardClass}" data-card-id="${escapeHtml(item.id)}">
            <div class="card-head">
              <div class="card-meta">
                <span class="kbd">${idx + 1}</span>
                <span class="card-label">${escapeHtml(item.label)}</span>
              </div>
            </div>
            <textarea class="edit-box" data-edit-input="${escapeHtml(item.id)}">${escapeHtml(editingText)}</textarea>
            <div class="card-actions">
              <button class="btn" data-action="cancel-edit">取消</button>
              <button class="btn btn-primary" data-action="send-edit" data-id="${escapeHtml(item.id)}" ${isSending ? "disabled" : ""}>
                ${capabilities.message ? "发送 (⌘↵)" : "复制"}
              </button>
            </div>
          </div>`;
      } else {
        contentHtml += `
          <div class="${cardClass}" data-card-id="${escapeHtml(item.id)}">
            <div class="card-head">
              <div class="card-meta">
                <span class="kbd">${idx + 1}</span>
                <span class="card-label">${escapeHtml(item.label)}</span>
              </div>
            </div>
            <div class="card-body" data-action="send" data-id="${escapeHtml(item.id)}" title="${capabilities.message ? "点击直接发送" : "点击复制"}">
              <p class="card-prompt">${escapeHtml(item.prompt)}</p>
            </div>
            <div class="card-actions">
              <button class="btn" data-action="edit" data-id="${escapeHtml(item.id)}" title="微调后再发">编辑</button>
              ${capabilities.updateModelContext ? `<button class="btn" data-action="attach" data-id="${escapeHtml(item.id)}" title="作为上下文胶囊附加到下条消息">附加</button>` : ""}
              <button class="btn" data-action="copy" data-id="${escapeHtml(item.id)}" title="复制到剪贴板">复制</button>
              <button class="btn btn-primary" data-action="send" data-id="${escapeHtml(item.id)}" ${isSending ? "disabled" : ""}>
                ${isSent ? "已发送 ✓" : isSending ? "发送中..." : capabilities.message ? "发送" : "复制"}
              </button>
            </div>
          </div>`;
      }
    });
    contentHtml += `</div>`;
  } else {
    contentHtml += `
      <div class="empty-box">
        <div class="empty-title">等待下一轮对话完成</div>
        <p class="empty-desc">每轮对话结束后，自动预测 1 条最可能的下一句提示词，点击即可直接发送。</p>
      </div>`;
  }

  root.innerHTML = `
    <div class="app">
      <div class="header">
        <div class="title-row">
          <span class="title">Next Prompt</span>
          <span class="status-badge ${statusMeta.cls}">
            <span class="dot"></span>
            <span>${escapeHtml(statusMeta.text)}</span>
          </span>
        </div>
        <div class="header-actions">
          <button class="icon-btn" id="btn-toggle" title="${config.enabled ? "暂停自动预测" : "恢复自动预测"}">
            ${config.enabled ? "暂停" : "恢复"}
          </button>
          <button class="icon-btn" id="btn-regen" ${isPredicting ? "disabled" : ""} title="重新预测 (R)">
            重测
          </button>
        </div>
      </div>

      <div class="toolbar">
        <div class="toolbar-left">
          <span class="toolbar-label">模型</span>
          <select class="model-select" id="model-select">${modelOptions}</select>
        </div>
        <button class="pin-btn ${config.ensureInline !== false ? "active" : ""}" id="btn-ensure-inline" title="若模型遗漏内联胶囊，Stop 钩子自动补发一次">
          ${config.ensureInline !== false ? "必出内联: 开" : "必出内联: 关"}
        </button>
      </div>

      ${
        sessions.length > 0
          ? `<div class="session-bar">
              <span class="toolbar-label">会话</span>
              <select class="session-select" id="session-select">${sessionOptions}</select>
              <button class="pin-btn ${pinnedConvId ? "active" : ""}" id="btn-pin" title="${pinnedConvId ? "已锁定当前会话，点此恢复自动跟随最新会话" : "锁定当前会话，防止其他并发会话覆盖此面板"}">
                ${pinnedConvId ? "已锁定" : "跟随最新"}
              </button>
            </div>`
          : ""
      }

      ${
        state.lastUserInput
          ? `<div class="context-strip" title="${escapeHtml(state.lastUserInput)}"><strong>上句:</strong>${escapeHtml(state.lastUserInput)}</div>`
          : ""
      }

      ${contentHtml}

      <div class="footer-tip">
        <span>快捷键：按 1 直接发送 · R 重测</span>
        <span>${capabilities.message ? "点击卡片直发" : "只读视图"}</span>
      </div>
    </div>
  `;

  bindEvents(suggestions, config);
}

function bindEvents(suggestions, config) {
  const byId = new Map(suggestions.map((s) => [s.id, s]));

  const toggleBtn = document.getElementById("btn-toggle");
  if (toggleBtn) {
    toggleBtn.onclick = () => updateConfig({ enabled: !config.enabled });
  }

  const regenBtn = document.getElementById("btn-regen");
  if (regenBtn) {
    regenBtn.onclick = () => regenerate();
  }

  const selectEl = document.getElementById("model-select");
  if (selectEl) {
    selectEl.onchange = (e) => {
      updateConfig({ model: e.target.value });
      showToast(`已切换模型: ${e.target.value}`);
    };
  }

  const ensureBtn = document.getElementById("btn-ensure-inline");
  if (ensureBtn) {
    ensureBtn.onclick = () => {
      const next = config.ensureInline === false;
      updateConfig({ ensureInline: next });
      showToast(next ? "已开启内联必出兜底" : "已关闭内联必出兜底");
    };
  }

  const sessionSelect = document.getElementById("session-select");
  if (sessionSelect) {
    sessionSelect.onchange = (e) => {
      pinnedConvId = e.target.value || null;
      pollState();
      showToast("已切换并锁定该会话");
    };
  }

  const pinBtn = document.getElementById("btn-pin");
  if (pinBtn) {
    pinBtn.onclick = () => {
      if (pinnedConvId) {
        pinnedConvId = null;
        showToast("已恢复自动跟随最新会话");
      } else {
        pinnedConvId = snapshot?.selectedConversationId || snapshot?.state?.conversationId || null;
        showToast("已锁定当前会话，不会被其他会话覆盖");
      }
      pollState();
    };
  }

  root.querySelectorAll("[data-action]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = el.getAttribute("data-action");
      const id = el.getAttribute("data-id");
      const item = id ? byId.get(id) : null;

      if (action === "send" && item) {
        sendPrompt(item.id, item.prompt);
      } else if (action === "copy" && item) {
        copyPrompt(item.prompt);
      } else if (action === "attach" && item) {
        attachPrompt(item.label, item.prompt);
      } else if (action === "edit" && item) {
        editingId = item.id;
        editingText = item.prompt;
        render();
        const ta = root.querySelector(`[data-edit-input="${CSS.escape(item.id)}"]`);
        if (ta) {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
      } else if (action === "cancel-edit") {
        editingId = null;
        editingText = "";
        render();
      } else if (action === "send-edit" && id) {
        const ta = root.querySelector(`[data-edit-input="${CSS.escape(id)}"]`);
        sendPrompt(id, ta ? ta.value : editingText);
      }
    });
  });

  root.querySelectorAll("[data-edit-input]").forEach((ta) => {
    ta.addEventListener("input", (e) => {
      editingText = e.target.value;
    });
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        const id = ta.getAttribute("data-edit-input");
        sendPrompt(id, ta.value);
      } else if (e.key === "Escape") {
        editingId = null;
        editingText = "";
        render();
      }
    });
  });
}

// Keyboard shortcuts when panel is focused and not typing in an input
window.addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName?.toLowerCase();
  if (tag === "textarea" || tag === "input" || tag === "select") return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  const suggestions = snapshot?.state?.suggestions || [];
  if (["1", "2", "3", "4"].includes(e.key)) {
    const idx = Number(e.key) - 1;
    if (suggestions[idx]) {
      e.preventDefault();
      sendPrompt(suggestions[idx].id, suggestions[idx].prompt);
    }
  } else if (e.key === "r" || e.key === "R") {
    e.preventDefault();
    regenerate();
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    pollState();
  }
});

// Register MCP App handlers BEFORE connect()
app.ontoolinput = () => {
  if (!snapshot) render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    snapshot = result.structuredContent;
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
    await pollState();
  } catch (err) {
    showToast(`连接宿主失败: ${err?.message || "未知错误"}`);
  }
}

init();
