// ==UserScript==
// @name         Gemini Notebook 一键同步到 Google Drive
// @namespace    local.notebook.sync
// @version      3.0
// @description  通过 Gemini 和 Notebook 接口直接保存对话、笔记、来源与图片到 Google Drive。
// @match        https://gemini.google.com/*
// @match        https://notebook.google.com/*
// @match        https://notebooklm.google.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      gemini.google.com
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      googleusercontent.com
// @connect      lh3.google.com
// @connect      gstatic.com
// ==/UserScript==

(function () {
  "use strict";

  const SYNC_VERSION = "3.0";
  const GEMINI = "https://gemini.google.com";
  const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

  const STORE_KEYS = {
    webhookUrl: "gas_webhook_url",
    secretToken: "secret_token",
    targetIds: "target_notebook_ids",
    chatNotebookMap: "chat_notebook_map_v1",
    fileOwners: "file_owners_v1:"
  };

  const PANEL_ID = "nb-sync-drive-panel";
  const MODAL_ID = "nb-sync-settings-modal";
  const state = {
    isSyncing: false,
    abortRequested: false,
    controller: null,
    account: "",
    selected: null,
    statusUntil: 0
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ===================== 本地配置读写（油猴私有存储） =====================
  function getConfig() {
    const rawIds = GM_getValue(STORE_KEYS.targetIds, []);
    const targetNotebookIds = Array.isArray(rawIds)
      ? rawIds.map((s) => String(s).trim()).filter(Boolean)
      : String(rawIds || "")
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);

    return {
      gasWebhookUrl: String(GM_getValue(STORE_KEYS.webhookUrl, "") || "").trim(),
      secretToken: String(GM_getValue(STORE_KEYS.secretToken, "") || "").trim(),
      targetNotebookIds
    };
  }

  function saveConfig({ gasWebhookUrl, secretToken, targetNotebookIds }) {
    GM_setValue(STORE_KEYS.webhookUrl, String(gasWebhookUrl || "").trim());
    GM_setValue(STORE_KEYS.secretToken, String(secretToken || "").trim());
    GM_setValue(
      STORE_KEYS.targetIds,
      Array.isArray(targetNotebookIds)
        ? targetNotebookIds.map((s) => String(s).trim()).filter(Boolean)
        : []
    );
  }

  function clearSecrets() {
    GM_deleteValue(STORE_KEYS.webhookUrl);
    GM_deleteValue(STORE_KEYS.secretToken);
  }

  // ===================== chatId -> 笔记本归属映射表 =====================
  function getChatNotebookMap() {
    const raw = GM_getValue(indexKey(), {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function saveChatNotebookEntries(entries) {
    if (!entries || entries.length === 0) return;
    const map = getChatNotebookMap();
    let changed = false;
    const now = Date.now();
    for (const { chatId, notebookId, notebookTitle, itemTitle } of entries) {
      if (!chatId || !notebookId) continue;
      const candidate = (notebookTitle || "").trim();
      const candidateUsable = candidate && !GENERIC_TITLE_RE.test(candidate);
      const prev = map[chatId];
      const prevUsable =
        prev && prev.notebookId === notebookId && prev.notebookTitle && !GENERIC_TITLE_RE.test(prev.notebookTitle);
      const finalTitle = sanitizeFileName(
        candidateUsable
          ? candidate
          : prevUsable
            ? prev.notebookTitle
            : `Notebook_${notebookId.slice(0, 8)}`
      );
      const title = itemTitle || (prev?.notebookId === notebookId && prev.itemTitle) || "";
      if (!prev || prev.notebookId !== notebookId || prev.notebookTitle !== finalTitle ||
          prev.itemTitle !== title) {
        map[chatId] = { notebookId, notebookTitle: finalTitle, itemTitle: title, updatedAt: now };
        changed = true;
      }
    }
    if (changed) {
      GM_setValue(indexKey(), map);
    }
  }

  function clearChatNotebookMap() {
    GM_deleteValue(indexKey());
  }

  // 注册油猴菜单命令
  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("⚙️ 配置 Webhook / Token", () => openSettingsModal());
    GM_registerMenuCommand("🗑️ 清空对话-笔记本归属索引", () => {
      if (confirm("确认清空已记录的“对话 → 笔记本”归属索引缓存吗？下次读取笔记本目录时会重建。")) {
        clearChatNotebookMap();
        refreshPanel();
        alert("已清空归属索引缓存。");
      }
    });
    GM_registerMenuCommand("🗑️ 清除本地敏感配置", () => {
      if (confirm("确认清除油猴本地保存的 GAS_WEBHOOK_URL 和 SECRET_TOKEN 吗？")) {
        clearSecrets();
        alert("已清除本地敏感配置。");
      }
    });
  }

  function sanitizeFileName(name) {
    return (
      (name || "Untitled")
        .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120) || "Untitled"
    );
  }

  function formatNow() {
    return new Date().toLocaleString("zh-CN", { hour12: false });
  }

  // ===================== 设置弹窗（不依赖 innerHTML，兼容 Trusted Types） =====================
  function openSettingsModal() {
    const existing = document.getElementById(MODAL_ID);
    if (existing) existing.remove();

    const cfg = getConfig();

    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      zIndex: "100000",
      background: "rgba(0, 0, 0, 0.45)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    });

    const box = document.createElement("div");
    Object.assign(box.style, {
      width: "440px",
      maxWidth: "92vw",
      background: "#fff",
      color: "#202124",
      borderRadius: "12px",
      padding: "20px",
      boxShadow: "0 12px 32px rgba(0,0,0,0.28)",
      boxSizing: "border-box"
    });

    const title = document.createElement("h3");
    title.textContent = "Gemini Notebook 同步设置（油猴本地存储）";
    Object.assign(title.style, { margin: "0 0 14px 0", fontSize: "16px", fontWeight: "600" });
    box.appendChild(title);

    const makeField = (labelText, inputEl, hintText) => {
      const wrap = document.createElement("div");
      wrap.style.marginBottom = "12px";

      const label = document.createElement("label");
      label.textContent = labelText;
      Object.assign(label.style, {
        display: "block",
        fontSize: "13px",
        fontWeight: "600",
        marginBottom: "5px"
      });
      wrap.appendChild(label);
      wrap.appendChild(inputEl);

      if (hintText) {
        const hint = document.createElement("div");
        hint.textContent = hintText;
        Object.assign(hint.style, { fontSize: "11px", color: "#5f6368", marginTop: "4px" });
        wrap.appendChild(hint);
      }
      return wrap;
    };

    const styleInput = (el) => {
      Object.assign(el.style, {
        width: "100%",
        padding: "8px 10px",
        border: "1px solid #dadce0",
        borderRadius: "6px",
        fontSize: "13px",
        boxSizing: "border-box",
        color: "#202124",
        background: "#fff"
      });
    };

    const urlInput = document.createElement("input");
    urlInput.type = "url";
    urlInput.placeholder = "https://script.google.com/macros/s/.../exec";
    urlInput.value = cfg.gasWebhookUrl;
    styleInput(urlInput);

    const tokenRow = document.createElement("div");
    Object.assign(tokenRow.style, { display: "flex", gap: "6px" });

    const tokenInput = document.createElement("input");
    tokenInput.type = "password";
    tokenInput.placeholder = "填写你的 SECRET_TOKEN";
    tokenInput.value = cfg.secretToken;
    styleInput(tokenInput);
    tokenInput.style.flex = "1";

    const toggleTokenBtn = document.createElement("button");
    toggleTokenBtn.type = "button";
    toggleTokenBtn.textContent = "显示";
    Object.assign(toggleTokenBtn.style, {
      padding: "0 10px",
      border: "1px solid #dadce0",
      borderRadius: "6px",
      background: "#f8f9fa",
      color: "#3c4043",
      fontSize: "12px",
      cursor: "pointer"
    });
    toggleTokenBtn.addEventListener("click", () => {
      const hidden = tokenInput.type === "password";
      tokenInput.type = hidden ? "text" : "password";
      toggleTokenBtn.textContent = hidden ? "隐藏" : "显示";
    });
    tokenRow.appendChild(tokenInput);
    tokenRow.appendChild(toggleTokenBtn);

    const idsInput = document.createElement("input");
    idsInput.type = "text";
    idsInput.placeholder = "留空表示所有笔记本；多个 ID 用逗号分隔";
    idsInput.value = cfg.targetNotebookIds.join(", ");
    styleInput(idsInput);

    box.appendChild(
      makeField("GAS Webhook URL", urlInput, "仅保存在油猴插件私有存储中，脚本源码不包含此地址")
    );
    box.appendChild(makeField("Secret Token", tokenRow, "与 Google Apps Script 里的校验 Token 一致"));
    box.appendChild(
      makeField("指定同步的笔记本 ID（可选）", idsInput, "留空则所有笔记本均生效。普通独立对话不受影响。")
    );

    const actions = document.createElement("div");
    Object.assign(actions.style, {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      marginTop: "16px"
    });

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.textContent = "清除敏感信息";
    Object.assign(clearBtn.style, {
      padding: "8px 12px",
      border: "1px solid #f2b8b5",
      borderRadius: "6px",
      background: "#fff",
      color: "#d93025",
      fontSize: "12px",
      cursor: "pointer"
    });
    clearBtn.addEventListener("click", () => {
      if (!confirm("确认清除本地保存的 Webhook 和 Token 吗？")) return;
      clearSecrets();
      urlInput.value = "";
      tokenInput.value = "";
    });

    const rightBtns = document.createElement("div");
    Object.assign(rightBtns.style, { display: "flex", gap: "8px" });

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "取消";
    Object.assign(cancelBtn.style, {
      padding: "8px 14px",
      border: "1px solid #dadce0",
      borderRadius: "6px",
      background: "#fff",
      color: "#3c4043",
      fontSize: "13px",
      cursor: "pointer"
    });
    cancelBtn.addEventListener("click", () => overlay.remove());

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.textContent = "保存配置";
    Object.assign(saveBtn.style, {
      padding: "8px 16px",
      border: "none",
      borderRadius: "6px",
      background: "#1a73e8",
      color: "#fff",
      fontSize: "13px",
      fontWeight: "600",
      cursor: "pointer"
    });
    saveBtn.addEventListener("click", () => {
      const ids = idsInput.value
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      saveConfig({
        gasWebhookUrl: urlInput.value,
        secretToken: tokenInput.value,
        targetNotebookIds: ids
      });
      overlay.remove();
      refreshPanel();
    });

    rightBtns.appendChild(cancelBtn);
    rightBtns.appendChild(saveBtn);
    actions.appendChild(clearBtn);
    actions.appendChild(rightBtns);
    box.appendChild(actions);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });

    overlay.appendChild(box);
    document.body.appendChild(overlay);
  }

  // 页面只负责当前地址、标题、所选条目与按钮。目录和正文均由 RPC 提供。
  const GENERIC_TITLE_RE =
    /^(google gemini|gemini|gemini notebook|notebooklm|与\s*gemini\s*对话|chat\s+with\s+gemini|新对话|new chat|untitled notebook|未命名笔记本|笔记本|notebook|对话|chats?|来源|sources?|文件|files?|工作室|studio|首页|home)$/i;

  function cleanDocTitle() {
    return (document.title || "")
      .replace(/^(?:Google Gemini|Gemini Notebook|NotebookLM|Gemini)\s+[-–—|]\s+/i, "")
      .replace(/\s*[-–—|]\s*(Google Gemini|Gemini Notebook|NotebookLM|Gemini|与\s*Gemini\s*对话|Chat with Gemini)\s*$/i, "")
      .trim();
  }
  const VALID_ID = /^[\w-]{1,160}$/;
  const CHAT_ID = /^c_[\w-]+$/;

  function parseRoute(href = location.href) {
    const url = new URL(href, location.href);
    const account = url.pathname.match(/^\/u\/(\d+)(?:\/|$)/)?.[1] ||
      (/^\d+$/.test(url.searchParams.get("authuser")) ? url.searchParams.get("authuser") : "");
    const notebook = url.pathname.match(/\/notebook\/([\w-]+)(?:\/(?:[\w-]+\/)*([\w-]+))?\/?$/);
    const chatId = url.pathname.match(/\/(?:app|gem\/[^/]+|chat)\/([\w-]+)\/?$/)?.[1];
    const item = [...url.searchParams].find(([key, val]) =>
      /^(item|note|chat|conversation|artifact|source|entry|doc)(Id|_id)?$/i.test(key) && VALID_ID.test(val));
    return {
      origin: url.origin,
      gemini: url.origin === GEMINI,
      account, prefix: account ? `/u/${account}` : "",
      path: url.pathname, chatId: chatId?.replace(/^c_/, "") || "",
      notebookId: notebook?.[1] || "",
      itemId: notebook?.[2] || item?.[1] || (VALID_ID.test(url.hash.slice(1)) ? url.hash.slice(1) : "")
    };
  }

  function indexKey() {
    const account = parseRoute().account;
    return STORE_KEYS.chatNotebookMap + (account && account !== "0" ? ":" + account : "");
  }

  function notebookAllowed(id) {
    const ids = getConfig().targetNotebookIds;
    return !id || !ids.length || ids.includes(id);
  }

  function folderFor(title) {
    return title ? ["Notebook", sanitizeFileName(title)] : [];
  }

  function formatDisplayTargetPath(folderPath) {
    return folderPath.length ? "Gemini_Sync/" + folderPath.join("/") : "Gemini_Sync（根目录）";
  }

  function usableTitle(value) {
    const title = String(value || "").trim().split(/\r?\n/)[0].trim();
    return GENERIC_TITLE_RE.test(title) ? "" : title;
  }

  function notebookName(id) {
    const exact = document.querySelector(`a[href$="/notebook/${id}"]`);
    const title = usableTitle(exact?.innerText) || usableTitle(exact?.getAttribute("aria-label"));
    if (title) return title;
    if (parseRoute().notebookId === id) {
      for (const el of document.querySelectorAll('input.notebook-title, [data-test-id="notebook-title"], main h1, [role="main"] h1, h1, [role="heading"][aria-level="1"]')) {
        if (el.closest("nav, article, user-query, model-response, chat-message, [role=dialog]")) continue;
        const candidate = usableTitle(el.value || el.innerText);
        if (candidate) return candidate;
      }
      const doc = usableTitle(cleanDocTitle());
      if (doc) return doc;
    }
    return Object.values(getChatNotebookMap()).find(v => v?.notebookId === id)?.notebookTitle ||
      `Notebook_${id.slice(0, 8)}`;
  }

  function currentTitle(chatId) {
    const link = document.querySelector(`a[href$="/app/${chatId}"], a[href$="/chat/${chatId}"]`);
    return usableTitle(link?.querySelector(".conversation-title")?.textContent || link?.innerText) ||
      usableTitle(cleanDocTitle());
  }

  // 同址抽屉只记 ID。绝不根据预览文字或同名标题推断正文。
  document.addEventListener("click", event => {
    const route = parseRoute();
    if (!route.notebookId || !(event.target instanceof Element)) return;
    const el = event.target;
    if (el.closest(`#${PANEL_ID}, #${MODAL_ID}, nav, [role=navigation], bard-sidenav`)) return;
    const link = el.closest("a[href]");
    if (route.gemini && link && link.origin === location.origin && notebookAllowed(route.notebookId)) {
      const target = parseRoute(link.href);
      const { chatId } = target;
      if (chatId && (target.account || "0") === (route.account || "0")) saveChatNotebookEntries([{
        chatId, notebookId: route.notebookId, notebookTitle: notebookName(route.notebookId),
        itemTitle: usableTitle(link.querySelector("h1,h2,h3,[role=heading]")?.innerText || link.innerText)
      }]);
    }
    const row = el.closest("[data-note-id], [data-source-id], [data-item-id], .source-container");
    if (row) {
      const id = row.dataset.noteId || row.dataset.sourceId || row.dataset.itemId ||
        row.querySelector('[id^="source-item-more-button-"]')?.id.slice("source-item-more-button-".length);
      state.selected = VALID_ID.test(id || "") ? { id, notebookId: route.notebookId } : null;
    } else if (el.closest('button[aria-label*="返回"], button[aria-label*="关闭"], button[aria-label="Back"], button[aria-label="Close"]')) {
      state.selected = null;
    }
  }, true);

  function selectedItemId(route) {
    if (!route.notebookId) return "";
    if (route.itemId) return route.itemId;
    const editor = [...document.querySelectorAll(
      "note-editor, .note-editor, [data-test-id=note-editor], .source-viewer, source-viewer, [data-test-id=source-viewer]"
    )].find(el => el.getClientRects().length && !el.closest('[hidden], [aria-hidden="true"]'));
    if (!editor) return "";
    const direct = editor.dataset.noteId || editor.dataset.sourceId || editor.querySelector("[data-note-id]")?.dataset.noteId;
    const linkedChat = editor.querySelector('a[href^="https://gemini.google.com/"][href*="/app/"]');
    if (!direct && linkedChat && editor.matches(".source-viewer, source-viewer, [data-test-id=source-viewer]")) {
      const id = parseRoute(linkedChat.href).chatId;
      if (id) return "c_" + id;
    }
    if (VALID_ID.test(direct || "")) return direct;
    return state.selected?.notebookId === route.notebookId ? state.selected.id : "";
  }

  // 每次点击创建一个客户端。会话字段只在内存中使用，绝不写入存储、日志或 GAS。
  const RPC = Object.freeze({
    directory: "MaZiqc", history: "hNvQHb",
    book: "rLM1Ne", notes: "cFji9", source: "hizoJc",
    conversations: "hPTbtc", turns: "khqZz"
  });
  const NOTE_OPTIONS = [2, null, [1], [1, null, null, null, null, null, null, null, null, null, [1, 3]]];

  function checkActive() {
    if (state.abortRequested) throw new Error("已中止");
    if ((parseRoute().account || "0") !== state.account) throw new Error("账号已切换，请重新保存。");
  }

  function parseSession(text) {
    const field = name => {
      const match = text.match(new RegExp('"' + name + '"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")'));
      if (!match) return "";
      try { return JSON.parse(match[1]); } catch { return ""; }
    };
    const at = field("SNlM0e");
    return at ? { at, sid: field("FdrFJe"), bl: field("cfb2h") } : null;
  }

  function readRpcResult(text, method) {
    const invalid = () => new Error(`${method} 未返回可识别的数据，请刷新页面检查登录状态或接口版本。`);
    // batchexecute 使用 XSSI 前缀和按字节计数的帧，中文字符不能按字节数切 JS 字符串。
    for (const line of text.replace(/^\uFEFF?\s*\)\]\}'/, "").split(/\r?\n/)) {
      if (!line.trim().startsWith("[")) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { throw invalid(); }
      if (!Array.isArray(frame)) throw invalid();
      for (const row of frame) {
        if (row?.[1] !== method) continue;
        if (row[0] === "er" || (row[0] === "wrb.fr" && typeof row[2] !== "string")) throw invalid();
        if (row[0] === "wrb.fr") {
          try { return JSON.parse(row[2]); } catch { throw invalid(); }
        }
      }
    }
    throw invalid();
  }

  // 只读请求可随时取消，GAS 写操作必须等到服务端确认。
  function readWithManager(options) {
    checkActive();
    const signal = state.controller.signal;
    return new Promise((resolve, reject) => {
      let request;
      const cleanup = () => signal.removeEventListener("abort", cancel);
      function fail(reason) {
        cleanup();
        reject(new Error(reason));
      }
      function cancel() {
        request?.abort?.();
        fail("已中止");
      }
      signal.addEventListener("abort", cancel, { once: true });
      request = GM_xmlhttpRequest({
        ...options,
        onload: response => { cleanup(); resolve(response); },
        onerror: () => fail("读取失败，请检查网络和油猴的站点访问权限。"),
        ontimeout: () => fail("读取超时"),
        onabort: () => fail("已中止")
      });
    });
  }

  // Notebook 页面只为 type 18 来源访问 Gemini。目标固定，不转发另一站点的会话字段。
  async function requestGemini(url, body) {
    if (url.origin !== GEMINI) throw new Error("跨站请求地址无效");
    const response = await readWithManager({
      method: body ? "POST" : "GET", url: url.href, data: body,
      headers: body ? formHeaders() : {}, timeout: 30000, anonymous: false
    });
    if (response.finalUrl && !response.finalUrl.startsWith(GEMINI + "/"))
      throw new Error("请先在同一账号下登录 Gemini。");
    return { status: response.status, text: response.responseText };
  }

  function formHeaders() {
    return { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Same-Domain": "1" };
  }

  async function readGoogle(url, body) {
    checkActive();
    const signal = state.controller.signal;
    if (url.origin !== location.origin) return requestGemini(url, body);
    try {
      const response = await fetch(url.href, {
        method: body ? "POST" : "GET", credentials: "same-origin", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        ...body && { body, headers: formHeaders() }
      });
      return { status: response.status, text: await response.text() };
    } catch {
      checkActive();
      throw new Error("读取 Google 接口失败，请检查登录状态及网络。");
    }
  }

  function createReader(route) {
    const sessions = new Map();
    let sequence = Math.floor(Math.random() * 90000) + 10000;
    async function loadSession(origin) {
      if (origin === location.origin) {
        for (const script of document.scripts) {
          if (script.src || !script.textContent.includes("SNlM0e")) continue;
          const local = parseSession(script.textContent);
          if (local) return local;
        }
      }
      const url = new URL(origin === GEMINI ? route.prefix + "/app" : route.path, origin);
      if (route.account) url.searchParams.set("authuser", route.account);
      const res = await readGoogle(url);
      const session = res.status === 200 && parseSession(res.text);
      if (!session) throw new Error(`未找到 ${url.host} 的登录会话，请用同一 Google 账号打开并刷新页面。`);
      return session;
    }

    return async function rpc(method, args, path) {
      checkActive();
      const gemini = method === RPC.directory || method === RPC.history;
      const origin = gemini ? GEMINI : route.origin;
      if (!gemini && !/^https:\/\/notebook(?:lm)?\.google\.com$/.test(origin)) {
        throw new Error("请从 Notebook 页面读取笔记。");
      }
      if (!sessions.has(origin)) sessions.set(origin, loadSession(origin));
      const auth = await sessions.get(origin);
      const app = gemini ? "BardChatUi" : "LabsTailwindUi";
      const url = new URL(`${route.prefix}/_/${app}/data/batchexecute`, origin);
      const body = new URLSearchParams({
        "f.req": JSON.stringify([[[method, JSON.stringify(args), null, "generic"]]]),
        at: auth.at
      }).toString();
      const params = url.searchParams;
      params.set("rpcids", method);
      params.set("source-path", route.prefix + path);
      if (auth.bl) params.set("bl", auth.bl);
      if (auth.sid) params.set("f.sid", auth.sid);
      if (route.account) params.set("authuser", route.account);
      params.set("hl", document.documentElement.lang || "zh-CN");
      params.set("rt", "c");
      for (let attempt = 0; attempt < 3; attempt++) {
        params.set("_reqid", String(sequence += 100000));
        const res = await readGoogle(url, body);
        checkActive();
        if (res.status === 200) return readRpcResult(res.text, method);
        if (![429, 500, 502, 503, 504].includes(res.status) || attempt === 2) {
          throw new Error(`${method} 读取失败（HTTP ${res.status}），请检查账号、权限或稍后重试。`);
        }
        await sleep(700 * 2 ** attempt);
      }
    };
  }

  async function readPages(load, label) {
    const tokens = new Set();
    const rows = [];
    let cursor = null;
    for (;;) {
      checkActive();
      const { entries, next } = await load(cursor);
      if (!Array.isArray(entries)) throw new Error(`${label}列表格式异常，已停止保存。`);
      rows.push(...entries);
      if (next == null || next === "") return rows;
      const key = JSON.stringify(next);
      if (!entries.length || tokens.has(key) || tokens.size >= 999) {
        throw new Error(`${label}分页异常，不能确认内容完整，已停止保存。`);
      }
      tokens.add(key);
      cursor = next;
    }
  }

  async function geminiDirectory(rpc, notebookId) {
    const scope = "notebooks/" + notebookId;
    const rows = await readPages(async token => {
      const result = await rpc(RPC.directory, [token ? 100 : 10, token, [null, null, 1, scope, 1]],
        "/notebook/" + notebookId);
      if (!Array.isArray(result) || result.length < 3) throw new Error("Gemini 目录响应异常。");
      return { entries: result[2] ?? [], next: result[1] };
    }, "Gemini 目录");
    const entries = new Map();
    for (const row of rows) {
      // 同一接口也能返回账号最近对话。必须逐条校验归属，不能只信请求的过滤条件。
      if (!Array.isArray(row) || !CHAT_ID.test(row[0]) || row[7] !== scope) {
        throw new Error("目录中有无法确认归属的对话，已停止保存。");
      }
      const chatId = row[0].slice(2);
      if (!entries.has(chatId)) entries.set(chatId, { kind: "chat", chatId, title: usableTitle(row[1]) });
    }
    return [...entries.values()];
  }

  // 图片只接受服务端附件字段中的 Google 图片地址，不按正文任意 URL 发起请求。
  function imageUrls(candidates) {
    const urls = new Set();
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      let url;
      try { url = new URL(candidate); } catch { continue; }
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          !/(^|\.)(googleusercontent|gstatic)\.com$/i.test(url.hostname)) continue;
      if (url.hostname.endsWith(".googleusercontent.com")) {
        const full = new URL(url.href);
        full.pathname = full.pathname.replace(/=(?:w|s)\d+(?:-[\w-]+)?$/i, "=s0");
        if (full.pathname === url.pathname && /^\/(?:gg|gg-dl)\//.test(full.pathname) && !full.pathname.includes("=")) {
          full.pathname += "=s0";
        }
        urls.add(full.href);
      }
      urls.add(url.href);
    }
    return [...urls];
  }

  function createImageCollector() {
    const refs = new Map();
    const prefix = "\uE000" + crypto.randomUUID() + ":";
    const pattern = new RegExp(prefix + "\\d+\uE001", "g");
    function mark(candidates, label = "图片", kind = "attachment") {
      const marker = prefix + refs.size + "\uE001";
      const alt = (typeof label === "string" && !/^(?:blob:|data:|https?:)/i.test(label) ? label : "图片")
        .replace(/\s+/g, " ").trim().slice(0, 160).replace(/[\\[\]|]/g, "\\$&") || "图片";
      refs.set(marker, { urls: imageUrls(candidates), alt, kind });
      return marker;
    }
    return { refs, pattern, mark };
  }

  async function readImageUrl(url) {
    const response = await readWithManager({
      method: "GET", url, responseType: "arraybuffer", timeout: 15000,
      anonymous: /(^|\.)gstatic\.com$/i.test(new URL(url).hostname)
    });
    if (response.status < 200 || response.status >= 300 || !response.response)
      throw new Error("图片不可用");
    return new Blob([response.response]);
  }

  async function imageBytes(blob) {
    if (!blob?.size || blob.size > MAX_IMAGE_BYTES) throw new Error("图片大小超限或为空");
    // 排除登录页、错误页和损坏文件。保留原始字节和动图，不重新编码。
    const decoded = await createImageBitmap(blob);
    decoded.close();
    const bytes = await blob.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    return { hash, blob };
  }

  async function downloadImage(ref) {
    for (const url of ref.urls) {
      if (state.abortRequested) return null;
      try { return await imageBytes(await readImageUrl(url)); } catch { /* 尝试预览地址 */ }
    }
    return null;
  }

  // 同一份 rich content 可能使用稀疏的数字字段，字段号比数组下标大 1。
  function richField(candidate, index) {
    const rich = candidate[12];
    if (!Array.isArray(rich)) return null;
    const sparse = rich.at(-1);
    if (sparse && !Array.isArray(sparse) && typeof sparse === "object" && sparse[index + 1] != null)
      return sparse[index + 1];
    return Array.isArray(rich[index]) ? rich[index] : null;
  }

  function uploadedPictures(prompt, images) {
    // [3] 仅包含本轮的新附件。[4] 是累积上下文，逐轮使用会把旧图复制到每一轮。
    const files = prompt?.[4]?.[0]?.[3] ?? [];
    if (!Array.isArray(files)) throw new Error("上传附件的格式发生变化。");
    return files.filter(file => /^image\//i.test(file?.[11] || "") || (!file?.[11] && file?.[1] === 1))
      .map(file => images.mark([file[3]], "所上传图片的预览图", "upload"));
  }

  function attribute(tag, name) {
    const raw = tag.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\\x27([^\\x27]*)\\x27)', 'i'));
    return (raw?.[1] || raw?.[2] || "").replace(/&(amp|quot|lt|gt|#39);/g,
      (_, key) => ({ amp: "&", quot: '"', lt: "<", gt: ">", "#39": "'" })[key]);
  }

  function renderAnswer(candidate, images) {
    let text = candidate[1]?.[0] ?? "";
    if (typeof text !== "string") throw new Error("Gemini 正文格式无法识别。");
    if (/^https?:\/\/googleusercontent\.com\/card_content\//.test(text) && typeof candidate[22]?.[0] === "string")
      text = candidate[22][0];

    const media = new Map();
    for (const picture of richField(candidate, 1) || []) {
      const src = picture?.[7]?.[0];
      if (typeof src !== "string") continue;
      media.set(src.split("/").pop(), {
        urls: [picture[0]?.[0]?.[0], picture[3]?.[0]?.[0]], alt: picture[0]?.[4] || "配图", kind: "web"
      });
    }
    const generated = richField(candidate, 7)?.[0] || [];
    for (const [i, picture] of generated.entries()) {
      const key = picture?.[1]?.[0] || `http://googleusercontent.com/image_generation_content/${i}`;
      const info = picture?.[0]?.[3];
      if (typeof key !== "string") continue;
      media.set(key.replace(/^https?:\/\/googleusercontent\.com\//, ""), {
        urls: [info?.[3]], alt: info?.[2] || "生成图", kind: "generated"
      });
    }
    const inserted = new Set();
    function emit(key, label) {
      const match = media.get(key);
      inserted.add(key);
      return images.mark(match?.urls || [], label || match?.alt || "图片", match?.kind || "missing");
    }
    // 只替换卡片协议。代码中的标签示例、表格、公式及普通 Markdown 保持原样。
    const render = part => part
      .replace(/!\[([^\]\n]*)\]\(https?:\/\/googleusercontent\.com\/(image_generation_content\/[\w-]+|image_agent_tag_[\w-]+)\)/g,
        (_, alt, key) => emit(key, alt))
      .replace(/<Image\b(?:[^>"']|"[^"]*"|'[^']*')*\/?>/g, tag => {
        const src = attribute(tag, "src");
        if (!src.startsWith("image_agent_tag_") && !media.has(src)) return tag;
        const caption = attribute(tag, "caption");
        return emit(src, attribute(tag, "alt")) + (caption ? "\n\n" + caption : "");
      })
      .replace(/<\/?(?:Carousel|Sequence|ElicitationsGroup)\b[^>]*>/g, tag => {
        const label = attribute(tag, "message");
        return label ? "\n\n" + label + "\n" : "";
      })
      .replace(/<Step\b[^>]*>/g, tag => "\n\n" + [attribute(tag, "title"), attribute(tag, "subtitle")].filter(Boolean).join(" — ") + "\n\n")
      .replace(/<\/Step>/g, "\n")
      .replace(/<Expansion\b[^>]*>/g, tag => attribute(tag, "term") + "（")
      .replace(/<\/Expansion>/g, "）")
      .replace(/<(?:FollowUp|Elicitation)\b[^>]*>/g, tag => "\n- " + (attribute(tag, "label") || attribute(tag, "query")))
      .replace(/<\/(?:FollowUp|Elicitation)>/g, "")
      .replace(/https?:\/\/googleusercontent\.com\/(image_generation_content\/[\w-]+|image_agent_tag_[\w-]+)/g,
        (_, key) => emit(key));
    const pieces = text.split(/(^[ \t]*(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*(?:`{3,}|~{3,})[ \t]*$|`+[^`\n]*`+)/gm);
    text = pieces.map((p, i) => i % 2 ? p : render(p)).join("");
    for (const [key, image] of media) {
      if (image.kind === "generated" && !inserted.has(key)) text += "\n\n" + emit(key);
    }
    return text.trim();
  }

  // 原生历史按时间倒序返回。保留选中的候选，不导出思考过程、被切换掉的回答或附件上下文。
  async function geminiHistory(rpc, chatId) {
    const cid = "c_" + chatId;
    const entries = await readPages(async cursor => {
      const data = await rpc(RPC.history, [cid, 10, cursor, 1, [0], [4, 52, 12], null, 1], "/app/" + chatId);
      if (!Array.isArray(data)) throw new Error("Gemini 历史响应异常。");
      return { entries: data[0], next: data[1] };
    }, "Gemini 历史");
    const unique = new Map();
    for (const turn of entries) {
      const id = turn?.[0]?.[1];
      if (!Array.isArray(turn) || turn[0]?.[0] !== cid || typeof id !== "string" || !id)
        throw new Error("返回了其他对话或没有消息 ID，已停止保存。");
      if (!unique.has(id)) unique.set(id, turn);
    }
    if (!unique.size) throw new Error("未取得任何已保存的对话消息。");
    const rows = [...unique.values()].reverse();
    const turns = [];
    const images = createImageCollector();
    for (const [i, row] of rows.entries()) {
      const parent = row[1]?.[1];
      if ((row[1]?.[0] && row[1][0] !== cid) || (parent && parent !== rows[i - 1]?.[0]?.[1]))
        throw new Error("对话历史存在缺页或分支，未覆盖已有文件。");
      const prompt = row[2]?.[0];
      const question = prompt?.[0] ?? "";
      if (typeof question !== "string") throw new Error("无法解析用户提问。");
      const uploads = uploadedPictures(prompt, images);
      const userText = [...uploads, question].filter(Boolean).join("\n\n").trim();
      if (userText) turns.push({ role: "user", text: userText, hasText: !!question.trim() });
      const candidates = row[3]?.[0];
      // 有多个候选时，下一轮指向的版本才是实际延续的分支。
      const selected = rows[i + 1]?.[1]?.[2] || row[3]?.[3];
      const choice = Array.isArray(candidates) && (selected
        ? candidates.find(candidate => candidate?.[0] === selected) : candidates[0]);
      if (!choice || (choice[8]?.[0] != null && choice[8][0] !== 2))
        throw new Error("有回答尚未完成或未找到选中的版本，请稍后重试。");
      const answer = renderAnswer(choice, images);
      if (!answer) throw new Error("有回答没有可导出的内容。");
      if (!userText) throw new Error("有提问缺少正文及可识别的图片，已停止保存。");
      turns.push({ role: "assistant", text: answer });
    }
    const latest = rows.at(-1);
    const notebookId = typeof latest[7] === "string" && latest[7].match(/^notebooks\/([\w-]+)$/)?.[1];
    return { turns, images, notebookId: notebookId || "", notebookTitle: notebookId && usableTitle(latest[9]?.[0]) };
  }

  function buildItem({ title, sourceId, url, notebookTitle, turns = [], images, body, domain }) {
    const folderPath = folderFor(notebookTitle);
    const users = turns.filter(t => t.role === "user").length;
    const bodyMd = body || turns.map(t =>
      (t.role === "user" ? "### 👤 用户" : "### ✨ Gemini") + "\n\n" + t.text
    ).join("\n\n---\n\n");
    if (!bodyMd.trim()) throw new Error("没有可保存的正文。");
    const meta = [
      "- 同步时间：" + formatNow(),
      notebookTitle ? "- 所属笔记本：" + notebookTitle : "- 分类：独立对话（未归入笔记本）",
      "- 保存目录：" + formatDisplayTargetPath(folderPath),
      "- 来源链接：" + url,
      "- 读取方式：" + domain,
      "- 导出版本：" + SYNC_VERSION,
      turns.length ? `- 消息条数：${turns.length}（用户 ${users}，Gemini ${turns.length - users}）` : ""
    ].filter(Boolean);
    return {
      title, fileName: sanitizeFileName(title), sourceId, folderPath, turns, images,
      content: `# ${title}\n\n${meta.join("\n")}\n\n---\n\n${bodyMd}\n`
    };
  }

  async function readChat(rpc, route, entry, notebook = null) {
    const { chatId } = entry;
    const result = await geminiHistory(rpc, chatId);
    let membership = notebook;
    if (!membership) {
      const cached = getChatNotebookMap()[chatId];
      membership = cached || (result.notebookId ? {
        notebookId: result.notebookId, notebookTitle: result.notebookTitle || notebookName(result.notebookId)
      } : null);
    }
    if (!notebookAllowed(membership?.notebookId)) throw new Error("该对话不在已配置的笔记本范围内。");
    const question = result.turns.find(t => t.role === "user" && t.hasText);
    const title = usableTitle(membership?.itemTitle) || usableTitle(entry.title) ||
      usableTitle(question?.text.replace(result.images.pattern, "").trim()) || "Chat_" + chatId;
    return buildItem({
      title, sourceId: "chat:" + chatId, notebookTitle: membership?.notebookTitle || "",
      url: GEMINI + route.prefix + "/app/" + chatId, turns: result.turns, images: result.images,
      domain: "Gemini 原始对话"
    });
  }

  // Notebook 站点还有独立的笔记、普通来源和主对话。类型 18 的索引会丢图片及部分轮次，
  // 因此从其元数据取 c_ ID，仍读取原始对话，绝不让索引文本覆盖原文。
  async function notebookDirectory(rpc, notebookId) {
    const path = "/notebook/" + notebookId;
    const result = await rpc(RPC.book, [notebookId, null, NOTE_OPTIONS, null, 0, [[null, null, [1]]]], path);
    const book = result?.[0];
    if (book?.[2] !== notebookId || !Array.isArray(book[1] ?? [])) throw new Error("Notebook 目录归属或格式异常。");
    const notebookTitle = usableTitle(book[0]) || notebookName(notebookId);
    const entries = [];
    const ids = new Set();
    const chats = new Set();
    for (const source of book[1] || []) {
      const id = source?.[0]?.[0];
      const meta = source?.[2];
      if (!VALID_ID.test(id || "") || !Array.isArray(meta)) throw new Error("Notebook 来源列表异常。");
      if (ids.has(id)) continue;
      ids.add(id);
      const title = usableTitle(source[1]) || "Source_" + id.slice(0, 8);
      if (meta[4] === 18) {
        const cid = meta[13]?.[0];
        if (!CHAT_ID.test(cid)) throw new Error("对话来源缺少 Gemini 原始 ID。");
        if (!chats.has(cid)) entries.push({ kind: "chat", id, chatId: cid.slice(2), title });
        chats.add(cid);
      } else {
        entries.push({ kind: "source", id, title, status: source[3]?.[1] });
      }
    }
    const notes = await rpc(RPC.notes, [notebookId, null, null, NOTE_OPTIONS], path);
    if (!Array.isArray(notes) || !Array.isArray(notes[0] ?? [])) throw new Error("笔记列表格式异常。");
    for (const note of notes[0] || []) {
      if (!note?.[1] || note[2] === 2) continue;
      const [id, fields] = note;
      if (!VALID_ID.test(id || "") || !Array.isArray(fields) || typeof fields[1] !== "string")
        throw new Error("笔记数据不完整。");
      const body = fields[1];
      if (/^\s*\{/.test(body)) {
        try { if (Array.isArray(JSON.parse(body)?.children)) continue; } catch { /* 普通文本 */ }
      }
      entries.push({ kind: "note", id, title: usableTitle(fields[4]) || "Note_" + id.slice(0, 8), body });
    }
    return { notebookId, notebookTitle, entries };
  }

  function renderSourceBlock(block) {
    const table = block?.[4]?.[2];
    if (Array.isArray(table)) {
      const rows = table.map(row => row[2].map(cell =>
        cell[2].map(renderSourceBlock).join("<br>").replace(/\|/g, "\\|").replace(/\n/g, "<br>")));
      if (!rows.length) return "";
      rows.splice(1, 0, rows[0].map(() => "---"));
      return rows.map(row => "| " + row.join(" | ") + " |").join("\n");
    }
    const paragraph = block?.[2];
    if (!Array.isArray(paragraph?.[0])) throw new Error("无法解析来源中的非文本内容。");
    const text = paragraph[0].map(span => {
      const value = span[2]?.[0], style = span[2]?.[1];
      if (typeof value !== "string") throw new Error("来源段落格式异常。");
      if (!value.trim()) return value;
      if (style?.[7]) return "`" + value + "`";
      const delim = (style?.[0] ? "**" : "") + (style?.[1] ? "*" : "");
      return delim + value + delim;
    }).join("");
    const list = paragraph[3];
    if (list?.[3]) {
      const marker = list[3]["102"] === 2 ? list[3]["101"] : "-";
      return "  ".repeat(Math.max(0, Math.min(8, Number(list[2]) || 0))) + marker + " " + text;
    }
    const level = paragraph[1]?.[1];
    return level >= 5 && level <= 9 ? "#".repeat(level - 3) + " " + text : text;
  }

  async function readNotebookText(rpc, route, entry, notebook) {
    const path = "/notebook/" + notebook.notebookId;
    const images = createImageCollector();
    let body = entry.body;
    if (entry.kind === "source") {
      if ([1, 5].includes(entry.status)) throw new Error("来源仍在处理，暂不覆盖已有文件。");
      const data = await rpc(RPC.source, [[entry.id], [2], NOTE_OPTIONS], path);
      const groups = data?.[3]?.[0];
      if (data?.[0]?.[0]?.[0] !== entry.id || data[0][2]?.[4] === 18 || !Array.isArray(groups))
        throw new Error("来源尚未就绪、身份不符或没有可用的索引正文。");
      body = groups.flatMap(group => group.map(renderSourceBlock)).join("\n\n");
    }
    // 笔记中可能含 HTML 图片或 Markdown 图片。只处理确实存在于笔记中的资源引用。
    body = body.replace(/<img\b[^>]*>/gi, tag => images.mark([attribute(tag, "src")], attribute(tag, "alt")))
      .replace(/!\[([^\]]*)\]\((https:\/\/[^)\s]+)\)/g, (match, alt, url) =>
        imageUrls([url]).length ? images.mark([url], alt) : match).trim();
    return buildItem({
      title: entry.title, sourceId: `item:${route.notebookId}:${entry.id}`,
      url: `${route.origin}${route.prefix}${path}?${entry.kind}Id=${encodeURIComponent(entry.id)}`,
      notebookTitle: notebook.notebookTitle, images, body,
      domain: entry.kind === "note" ? "Notebook 笔记" : "Notebook 来源索引文本"
    });
  }

  async function notebookMainChat(rpc, route, notebook) {
    const path = "/notebook/" + route.notebookId;
    const list = await rpc(RPC.conversations, [[], null, route.notebookId, 20], path);
    if (!Array.isArray(list) || !Array.isArray(list[0] ?? [])) throw new Error("主对话列表格式异常。");
    const first = list[0]?.[0];
    if (first == null) return null;
    const cid = Array.isArray(first) ? first[0] : first;
    if (!VALID_ID.test(cid || "")) throw new Error("主对话标识不可用。");
    const raw = await readPages(async token => {
      const args = [NOTE_OPTIONS, null, null, cid, 20];
      if (token) args.push(token);
      const page = await rpc(RPC.turns, args, path);
      if (!Array.isArray(page)) throw new Error("主对话响应异常。");
      return { entries: page[0] ?? [], next: page[1] };
    }, "Notebook 主对话");
    if (!raw.length) return null;
    const turns = [], seen = new Set();
    for (const row of raw.reverse()) {
      const key = row[2] + ":" + row[0];
      if (row[0] != null && seen.has(key)) continue;
      seen.add(key);
      const text = row[2] === 1 ? row[3] : row[2] === 2 ? row[4]?.[0]?.[0] : null;
      if (typeof text !== "string" || !text.trim()) throw new Error("主对话消息格式异常。");
      turns.push({ role: row[2] === 1 ? "user" : "assistant", text, hasText: true });
    }
    return buildItem({
      title: "笔记本主对话", sourceId: "main:" + route.notebookId, notebookTitle: notebook.notebookTitle,
      url: route.origin + route.prefix + path, turns, images: createImageCollector(), domain: "Notebook 主对话"
    });
  }

  function assignFileName(item, owners, used) {
    const base = sanitizeFileName(item.fileName).replace(/\.md$/i, "").trim() || "Untitled";
    const shortId = item.sourceId && sanitizeFileName(item.sourceId.split(":").pop()).slice(-6);
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : ` (${n === 2 && shortId ? shortId : n})`;
      const name = base.slice(0, 120 - suffix.length).trim() + suffix;
      const key = name.toLowerCase();
      if (used.has(key) || (owners.has(key) && owners.get(key) !== item.sourceId)) continue;
      used.add(key);
      return { fileName: name, content: item.content, sourceId: item.sourceId };
    }
  }

  // ===================== 上传到 Google Drive (GAS) =====================
  function ensureConfigured() {
    const cfg = getConfig();
    if (!cfg.gasWebhookUrl || !cfg.secretToken) {
      openSettingsModal();
      return null;
    }
    return cfg;
  }

  function postToGas(payloadObj, timeoutMs = 35000) {
    return new Promise((resolve, reject) => {
      checkActive();
      const cfg = getConfig();
      if (!cfg.gasWebhookUrl) {
        openSettingsModal();
        reject(new Error("尚未配置 GAS Webhook URL，请在弹出的设置窗口中填写"));
        return;
      }
      const startedAt = Date.now();
      GM_xmlhttpRequest({
        method: "POST",
        url: cfg.gasWebhookUrl,
        anonymous: false,
        timeout: timeoutMs,
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        data: JSON.stringify({
          token: cfg.secretToken,
          ...payloadObj
        }),
        onload: (res) => {
          const elapsed = Date.now() - startedAt;
          try {
            const data = JSON.parse(res.responseText);
            if (data.ok) {
              console.log(`[NB-Sync] GAS 上传成功 (${elapsed}ms)`, data);
              resolve(data);
            } else {
              reject(new Error(data.error || "GAS 返回未知错误"));
            }
          } catch (_) {
            console.error(`[NB-Sync] 返回异常 (${elapsed}ms, status=${res.status})`);
            reject(new Error("GAS 返回非 JSON，请检查部署权限、登录态或代理是否放行 script.google.com"));
          }
        },
        ontimeout: () => {
          reject(
            new Error(
              `上传超时（>${Math.round(timeoutMs / 1000)}秒）。请检查代理规则是否包含 script.google.com 和 script.googleusercontent.com`
            )
          );
        },
        onerror: () => {
          reject(
            new Error(
              "网络请求失败，请检查代理是否覆盖 script.google.com 和 script.googleusercontent.com"
            )
          );
        }
      });
    });
  }

  function createDriveSession(folderPath, ui, whole = false) {
    const storeKey = STORE_KEYS.fileOwners + JSON.stringify(folderPath);
    return {
      folderPath, storeKey, ui, whole,
      owners: new Map(GM_getValue(storeKey, [])), used: new Set(),
      written: 0, imageCount: 0, failures: [], oldServer: false
    };
  }

  async function asBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 32768) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32768)));
    }
    return btoa(chunks.join(""));
  }

  async function syncImageFiles(session, fileName, files) {
    const saved = new Map();
    async function send(images) {
      const res = await postToGas({ action: "images", folderPath: session.folderPath, fileName, images }, 65000);
      if (!Array.isArray(res.images)) throw new Error("图片接口不可用");
      for (const result of res.images) {
        if (files.has(result.hash) && /^\d{3,}\.(png|jpg|gif|webp|avif)$/.test(result.fileName)) {
          saved.set(result.hash, result.fileName);
        }
      }
    }
    if (!files.size || session.oldServer || state.abortRequested) return saved;
    try {
      await send(Array.from(files.keys(), hash => ({ hash })));
    } catch (err) {
      session.oldServer = /Empty content|图片接口不可用/i.test(err.message);
      console.warn("[NB-Sync] 无法核对图片，保留文字", err.message);
      return saved;
    }
    const missing = Array.from(files).filter(([hash]) => !saved.has(hash));
    for (let i = 0; i < missing.length && !state.abortRequested;) {
      const batch = [];
      let size = 0;
      while (i < missing.length && batch.length < 6) {
        const [hash, blob] = missing[i];
        if (size && size + blob.size > 3 * 1024 * 1024) break;
        i++;
        size += blob.size;
        batch.push({ hash, data: await asBase64(blob) });
      }
      try {
        await send(batch);
      } catch (err) {
        console.warn("[NB-Sync] 部分图片上传失败，继续保存文字", err.message);
      }
    }
    return saved;
  }

  async function prepareDriveItem(session, payload) {
    const item = assignFileName(payload, session.owners, session.used);
    const { images } = payload;
    const markers = Array.from(new Set(item.content.match(images.pattern)));
    if (!markers.length) return item;
    const files = new Map();
    const hashes = new Map();
    const downloads = new Map();
    let saved = new Map();
    try {
      for (const marker of markers) {
        if (state.abortRequested || session.oldServer) break;
        setSyncingUI(session.ui, `正在读取图片 (${hashes.size + 1}/${markers.length})...`, session.whole);
        const ref = images.refs.get(marker);
        const key = ref.urls.length ? JSON.stringify(ref.urls) : marker;
        const image = downloads.get(key) || await downloadImage(ref);
        if (image) downloads.set(key, image);
        if (image) files.set(image.hash, image.blob);
        hashes.set(marker, image?.hash);
      }
      if (!state.abortRequested && files.size) {
        setSyncingUI(session.ui, `正在保存图片 (${files.size} 张)...`, session.whole);
        saved = await syncImageFiles(session, item.fileName, files);
      }
    } catch (err) {
      console.warn("[NB-Sync] 图片处理失败，继续保存文字", err.message);
    }
    // 只写入 Drive 已确认存在的相对路径，不把登录链接或 Base64 放进 Markdown。
    const folder = item.fileName.replace(/[ #%()[\]]/g, ch => "%" + ch.charCodeAt(0).toString(16));
    let failed = 0;
    item.content = item.content.replace(images.pattern, marker => {
      const name = saved.get(hashes.get(marker));
      const alt = images.refs.get(marker).alt || "图片";
      if (name) {
        session.imageCount++;
        return `![${alt}](assets/${folder}/${name})`;
      }
      failed++;
      return `〔图片未保存：${alt}〕`;
    });
    if (failed) session.failures.push({ fileName: item.fileName, failed });
    return item;
  }

  function reportImageResults(session) {
    if (!session.failures.length) return;
    const count = session.failures.reduce((sum, it) => sum + it.failed, 0);
    const list = session.failures.map(it => `${it.fileName}.md（${it.failed} 张）`).join("\n");
    const hint = session.oldServer ? "请将 Code.gs 更新到 2.9 并重新部署，再次保存。" :
      "未保存的位置已标注。可刷新登录状态后再次保存。";
    alert(`正文已保存，${count} 张图片未保存。\n${list}\n\n${hint}`);
  }

  function uploadToDrive({ fileName, folderPath = [], content }) {
    const cleanFolderPath = Array.isArray(folderPath)
      ? folderPath.map((seg) => sanitizeFileName(seg)).filter(Boolean)
      : [];
    return postToGas(
      {
        fileName: sanitizeFileName(fileName),
        folderPath: cleanFolderPath,
        subFolder: cleanFolderPath.join("/"),
        content
      },
      35000
    );
  }

  // 批量上传：单次 GAS 请求写入同目录最多 8 个独立 .md 文件（需配合新版 Code.gs）
  async function uploadItemsBatchToDrive(session, items, onProgress) {
    const { folderPath: cleanFolderPath, owners, storeKey } = session;
    const CHUNK_SIZE = 8;
    const uploadedNames = [];

    for (let start = 0; start < items.length; start += CHUNK_SIZE) {
      if (state.abortRequested) break;
      const chunk = items.slice(start, start + CHUNK_SIZE);
      if (onProgress) {
        onProgress(Math.min(start + chunk.length, items.length), items.length);
      }

      if (chunk.length === 1) {
        await uploadToDrive({
          fileName: chunk[0].fileName,
          folderPath: cleanFolderPath,
          content: chunk[0].content
        });
      } else {
        const result = await postToGas(
          {
            folderPath: cleanFolderPath,
            subFolder: cleanFolderPath.join("/"),
            items: chunk.map((it) => ({
              fileName: sanitizeFileName(it.fileName),
              content: it.content
            }))
          },
          50000
        );
        if (result.count !== chunk.length) throw new Error("Drive 返回的保存数量与提交数量不符，请检查 Apps Script 部署。");
      }
      for (const it of chunk) {
        uploadedNames.push(it.fileName);
        if (it.sourceId) owners.set(it.fileName.toLowerCase(), it.sourceId);
        session.written++;
      }
      GM_setValue(storeKey, Array.from(owners));
    }

    return uploadedNames;
  }

  function updateIndex(book) {
    const entries = book.entries.filter(e => e.kind === "chat").map(e => ({
      chatId: e.chatId, itemTitle: e.title, notebookId: book.notebookId, notebookTitle: book.notebookTitle
    }));
    saveChatNotebookEntries(entries);
    if (!book.complete) return;
    const live = new Set(entries.map(e => e.chatId));
    const saved = getChatNotebookMap();
    let changed = false;
    for (const [id, value] of Object.entries(saved)) {
      if (value?.notebookId !== book.notebookId || live.has(id)) continue;
      delete saved[id];
      changed = true;
    }
    if (changed) GM_setValue(indexKey(), saved);
  }

  async function readSelection(route, whole, ui) {
    const rpc = createReader(route);
    const id = route.notebookId;
    const itemId = selectedItemId(route);
    const scope = id || getChatNotebookMap()[route.chatId]?.notebookId;
    if (!notebookAllowed(scope)) throw new Error("不在指定的笔记本范围内。");
    if (route.gemini && route.chatId && !whole) {
      const item = await readChat(rpc, route, { chatId: route.chatId, title: currentTitle(route.chatId) });
      return { items: [item], failed: [] };
    }
    if (!id) throw new Error("请先打开笔记本或已保存的对话。");
    const book = route.gemini ? {
      notebookId: id, notebookTitle: notebookName(id), entries: await geminiDirectory(rpc, id), complete: true
    } : await notebookDirectory(rpc, id);
    checkActive();
    updateIndex(book);
    let jobs = book.entries;
    if (whole) {
      if (!route.gemini) jobs = [{ kind: "main", title: "笔记本主对话" }, ...jobs];
    } else if (itemId) {
      jobs = jobs.filter(x => x.id === itemId || x.chatId === itemId.replace(/^c_/, ""));
      if (jobs.length !== 1) throw new Error("无法唯一匹配当前条目，请重新打开目标条目。");
    } else if (!route.gemini) {
      jobs = [{ kind: "main", title: "笔记本主对话" }];
    } else {
      throw new Error("请打开单条对话。");
    }

    const results = new Array(jobs.length);
    const failed = [];
    let next = 0, completed = 0;
    async function worker() {
      while (next < jobs.length) {
        checkActive();
        const index = next++, job = jobs[index];
        try {
          if (job.kind === "main") results[index] = await notebookMainChat(rpc, route, book);
          else if (job.kind === "chat") results[index] = await readChat(rpc, route, job, book);
          else results[index] = await readNotebookText(rpc, route, job, book);
        } catch (err) {
          checkActive();
          failed.push({ title: job.title, message: err.message });
        }
        if (!state.abortRequested) setSyncingUI(ui, `已读取 ${++completed}/${jobs.length}`, true);
      }
    }
    // 中止后等全部任务退出，避免残余请求影响下次点击。
    const workers = await Promise.allSettled(Array.from({ length: Math.min(jobs.length, 3) }, worker));
    checkActive();
    const stopped = workers.find(result => result.status === "rejected");
    if (stopped) throw stopped.reason;
    const items = results.filter(Boolean);
    if (!whole && failed.length) throw new Error(failed[0].message);
    return { items, failed, notebookTitle: book.notebookTitle };
  }

  async function diagnose(selection, route) {
    const { items, failed, notebookTitle } = selection;
    const cfg = getConfig();
    let gasVersion = "未配置 Webhook 或 Token";
    if (cfg.gasWebhookUrl && cfg.secretToken) {
      try {
        const result = await postToGas({ action: "version" }, 15000);
        gasVersion = result.gasVersion ? "v" + result.gasVersion : "旧部署未返回版本号";
      } catch (err) {
        gasVersion = /Unknown action|Empty content/i.test(err.message)
          ? "旧部署未返回版本号" : "检测失败（" + err.message + "）";
      }
    }
    const summary = items.map(item => {
      const users = item.turns.filter(t => t.role === "user");
      const pictures = [...item.images.refs.values()];
      return {
        title: item.title, sourceId: item.sourceId, userTurns: users.length,
        assistantTurns: item.turns.length - users.length, userTexts: users.filter(t => t.hasText).length,
        uploadedImages: pictures.filter(p => p.kind === "upload").length, images: pictures.length,
        unavailable: pictures.filter(p => !p.urls.length).length
      };
    });
    const total = field => summary.reduce((n, s) => n + s[field], 0);
    const report = {
      scriptVersion: SYNC_VERSION, gasVersion, route, url: location.origin + route.path,
      targetDir: formatDisplayTargetPath(items[0]?.folderPath || folderFor(notebookTitle)),
      detectedItemsCount: items.length, userTurns: total("userTurns"), userTexts: total("userTexts"),
      uploadedImages: total("uploadedImages"), assistantTurns: total("assistantTurns"),
      images: total("images"), unavailable: total("unavailable"),
      sampleTurns: items.length === 1 ? items[0].turns.slice(0, 6).map(t => ({
        role: t.role, extractedLen: t.text.length, textPreview: t.text.replace(items[0].images.pattern, "[图片]").slice(0, 80)
      })) : [],
      entries: summary, failed
    };
    console.log("[NB-Sync 诊断报告]", report);
    alert([
      `油猴 v${SYNC_VERSION} / GAS ${gasVersion}`, "保存目录：" + report.targetDir,
      `接口读取 ${items.length} 条，失败 ${failed.length} 条`,
      `用户 ${report.userTurns} 条，其中有文字 ${report.userTexts} 条，Gemini ${report.assistantTurns} 条`,
      `图片引用 ${report.images} 处，含用户上传 ${report.uploadedImages} 张，缺少地址 ${report.unavailable} 处`,
      ...failed.slice(0, 5).map(f => f.title + "：" + f.message),
      "仅检查接口结果，未上传正文或图片。明细见浏览器控制台。"
    ].join("\n"));
  }

  async function runSync(ui, mode) {
    if (state.isSyncing || (mode !== "diagnose" && !ensureConfigured())) return;
    const route = parseRoute();
    const whole = mode === "whole" || (mode === "diagnose" && route.notebookId && !selectedItemId(route));
    state.isSyncing = true;
    state.abortRequested = false;
    state.account = route.account || "0";
    state.controller = new AbortController();
    setSyncingUI(ui, whole ? "正在读取笔记本目录…" : "正在读取正文…", true);
    let session;
    try {
      const selection = await readSelection(route, whole, ui);
      checkActive();
      if (mode === "diagnose") {
        await diagnose(selection, route);
        showDoneStatus(ui, "诊断完成");
        return;
      }
      const { items, failed } = selection;
      if (!items.length) throw new Error(failed[0]?.message || "没有可保存的已完成条目。");
      session = createDriveSession(items[0].folderPath, ui, whole);
      const pending = [];
      for (const item of items) {
        checkActive();
        pending.push(await prepareDriveItem(session, item));
      }
      checkActive();
      const names = await uploadItemsBatchToDrive(session, pending,
        (done, total) => setSyncingUI(ui, `正在保存到 Drive ${done}/${total}`, whole));
      checkActive();
      const label = whole ? `${names.length} 条` : names[0] + ".md";
      const pictures = session.imageCount ? ` · ${session.imageCount} 张图片` : "";
      showDoneStatus(ui, `已保存 ${label}${pictures}` + (failed.length ? ` · 失败 ${failed.length} 条` : " ✓"));
      reportImageResults(session);
      if (failed.length) {
        alert([`仅完成部分保存，成功 ${names.length} 条，失败 ${failed.length} 条。失败条目未覆盖。`,
          ...failed.map(f => f.title + "：" + f.message)].join("\n"));
      }
    } catch (err) {
      const count = session?.written || 0;
      if (state.abortRequested) showDoneStatus(ui, `已中止，已确认保存 ${count} 条正文`);
      else showErrorStatus(ui, (count ? `已保存 ${count} 条。` : "") + err.message);
    } finally {
      state.controller = null;
      state.isSyncing = false;
      state.statusUntil = Date.now() + 2200;
      refreshPanel();
    }
  }

  // ===================== 悬浮按钮 UI =====================
  function styleBtn(btn, bg) {
    Object.assign(btn.style, {
      padding: "9px 14px",
      background: bg,
      color: "#fff",
      border: "none",
      borderRadius: "20px",
      fontSize: "13px",
      fontWeight: "600",
      cursor: "pointer",
      boxShadow: "0 4px 12px rgba(0,0,0,0.22)",
      whiteSpace: "nowrap"
    });
  }

  function getOrCreatePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel._ui;

    panel = document.createElement("div");
    panel.id = PANEL_ID;
    Object.assign(panel.style, {
      position: "fixed",
      right: "20px",
      bottom: "20px",
      zIndex: "99999",
      display: "flex",
      alignItems: "center",
      gap: "8px",
      maxWidth: "calc(100vw - 40px)",
      flexWrap: "wrap",
      justifyContent: "flex-end",
      fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    });

    const btnNotebook = document.createElement("button");
    btnNotebook.textContent = "保存整个笔记本";
    styleBtn(btnNotebook, "#1a73e8");

    const btnChat = document.createElement("button");
    btnChat.textContent = "保存当前对话";
    styleBtn(btnChat, "#0b57d0");

    const btnStatus = document.createElement("button");
    btnStatus.disabled = true;
    styleBtn(btnStatus, "#1a73e8");
    btnStatus.style.maxWidth = "80vw";
    btnStatus.style.overflow = "hidden";
    btnStatus.style.textOverflow = "ellipsis";
    btnStatus.style.display = "none";
    btnStatus.style.cursor = "default";

    const btnAbort = document.createElement("button");
    btnAbort.textContent = "中止";
    styleBtn(btnAbort, "#d93025");
    btnAbort.style.display = "none";

    const btnSettings = document.createElement("button");
    btnSettings.textContent = "设置";
    styleBtn(btnSettings, "#3c4043");
    btnSettings.style.padding = "9px 11px";
    btnSettings.style.fontSize = "12px";

    const btnDiag = document.createElement("button");
    btnDiag.textContent = `诊断 v${SYNC_VERSION}`;
    styleBtn(btnDiag, "#5f6368");
    btnDiag.style.padding = "9px 11px";
    btnDiag.style.fontSize = "12px";

    const ui = { panel, btnNotebook, btnChat, btnStatus, btnAbort, btnSettings, btnDiag };
    panel._ui = ui;

    btnNotebook.addEventListener("click", () => runSync(ui, "whole"));
    btnChat.addEventListener("click", () => runSync(ui, "single"));
    btnAbort.addEventListener("click", () => {
      state.abortRequested = true;
      state.controller?.abort();
      btnAbort.disabled = true;
      btnAbort.textContent = "中止中...";
    });
    btnSettings.addEventListener("click", openSettingsModal);
    btnDiag.addEventListener("click", () => runSync(ui, "diagnose"));

    panel.appendChild(btnNotebook);
    panel.appendChild(btnChat);
    panel.appendChild(btnStatus);
    panel.appendChild(btnAbort);
    panel.appendChild(btnSettings);
    panel.appendChild(btnDiag);
    document.body.appendChild(panel);
    return ui;
  }

  function setSyncingUI(ui, text, allowAbort = false) {
    ui.btnNotebook.style.display = "none";
    ui.btnChat.style.display = "none";
    ui.btnSettings.style.display = "none";
    ui.btnDiag.style.display = "none";
    ui.btnStatus.style.display = "inline-block";
    ui.btnStatus.style.background = "#1a73e8";
    ui.btnStatus.textContent = text;
    ui.btnAbort.style.display = allowAbort ? "inline-block" : "none";
    ui.btnAbort.disabled = false;
    ui.btnAbort.textContent = "中止";
  }

  function showDoneStatus(ui, text) {
    ui.btnAbort.style.display = "none";
    ui.btnStatus.style.display = "inline-block";
    ui.btnStatus.style.background = "#188038";
    ui.btnStatus.textContent = text;
  }

  function showErrorStatus(ui, msg, showAlert = true) {
    ui.btnAbort.style.display = "none";
    ui.btnStatus.style.display = "inline-block";
    ui.btnStatus.style.background = "#d93025";
    ui.btnStatus.textContent = "同步失败";
    console.error("[NB-Sync]", msg);
    if (showAlert) alert("同步失败：" + msg);
  }

  function refreshPanel() {
    if (state.isSyncing) return;
    const route = parseRoute();
    const { notebookId, chatId } = route;
    const selected = selectedItemId(route);
    const known = chatId ? getChatNotebookMap()[chatId] : null;
    const allowed = notebookAllowed(notebookId || known?.notebookId);
    const showWhole = !!(allowed && notebookId && !selected);
    const showSingle = !!(allowed && (route.gemini ? chatId || selected : notebookId));
    const existing = document.getElementById(PANEL_ID);
    if (!showWhole && !showSingle) {
      if (existing) existing.style.display = "none";
      return;
    }
    const ui = getOrCreatePanel();
    ui.panel.style.display = "flex";
    ui.btnStatus.style.display = Date.now() < state.statusUntil ? "inline-block" : "none";
    ui.btnAbort.style.display = "none";
    ui.btnSettings.style.display = "inline-block";
    ui.btnDiag.style.display = "inline-block";
    ui.btnNotebook.style.display = showWhole ? "inline-block" : "none";
    ui.btnChat.style.display = showSingle ? "inline-block" : "none";
    const title = notebookId ? notebookName(notebookId) : known?.notebookTitle;
    const dest = formatDisplayTargetPath(folderFor(title));
    ui.btnNotebook.title = "通过接口直接读取并保存到 " + dest;
    ui.btnChat.textContent = selected ? "保存当前条目" : (notebookId && !route.gemini ? "保存主对话" : "保存当前对话");
    ui.btnChat.title = "保存到 " + dest;
    ui.btnDiag.title = "只读取并核对当前范围，不保存正文及图片";
  }

  refreshPanel();
  setInterval(refreshPanel, 1000);
})();
