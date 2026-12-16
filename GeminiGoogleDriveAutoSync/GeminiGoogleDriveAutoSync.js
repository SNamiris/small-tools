// ==UserScript==
// @name         Gemini Notebook 一键同步到 Google Drive
// @namespace    local.notebook.sync
// @version      2.9
// @description  将对话、笔记或整个笔记本一键保存到 Google Drive，含 Markdown 和本地图片。
// @match        https://gemini.google.com/*
// @match        https://notebook.google.com/*
// @match        https://notebooklm.google.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      googleusercontent.com
// @connect      gstatic.com
// ==/UserScript==

(function () {
  "use strict";

  const SYNC_VERSION = "2.9";
  // ===================== 默认非敏感选项 =====================
  // 是否包含模型的思考过程（折叠的 thinking 区块）
  const INCLUDE_THINKING = false;
  // ==========================================================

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
    pendingNotebookClick: null,
    openNote: null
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
    const raw = GM_getValue(STORE_KEYS.chatNotebookMap, {});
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
      GM_setValue(STORE_KEYS.chatNotebookMap, map);
    }
  }

  function clearChatNotebookMap() {
    GM_deleteValue(STORE_KEYS.chatNotebookMap);
  }

  // 注册油猴菜单命令
  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("⚙️ 配置 Webhook / Token", () => openSettingsModal());
    GM_registerMenuCommand("🗑️ 清空对话-笔记本归属索引", () => {
      if (confirm("确认清空已记录的“对话 → 笔记本”归属索引缓存吗？重新进入笔记本页面会自动重建。")) {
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
      makeField("指定同步的笔记本 ID（可选）", idsInput, "留空则所有笔记本均生效；普通单条对话始终支持同步（每条对话均单独保存为 .md 文件）")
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

  // ===================== 路由与归属识别（区分笔记本条目 vs 普通单条） =====================
  function extractChatIdFromPath(path) {
    const m = (path || "").match(/\/(?:app|gem\/[^/?#]+|chat)\/([^/?#]+)/);
    return m ? m[1] : null;
  }

  function parseRoute(urlStr = location.href) {
    const url = new URL(urlStr, location.href);
    const path = url.pathname;
    const nbMatch = path.match(/\/notebook\/([^/?#]+)(?:\/(?:[^/?#]+\/)*([^/?#]+))?\/?$/);
    const chatId = extractChatIdFromPath(path);
    let itemParamId = null;
    for (const [k, v] of url.searchParams.entries()) {
      if (v && /^(?:item|note|chat|conversation|artifact|source|entry|doc)(?:Id|_id)?$/i.test(k)) {
        itemParamId = v;
        break;
      }
    }
    if (!itemParamId && url.hash && !/^#\/?$/.test(url.hash)) {
      itemParamId = url.hash.slice(1);
    }

    return {
      host: url.hostname,
      path,
      href: url.href,
      notebookId: nbMatch ? nbMatch[1] : null,
      subItemId: nbMatch && nbMatch[2] ? nbMatch[2] : null,
      chatId,
      itemParamId,
      hasItemParam: Boolean(itemParamId)
    };
  }

  function findCachedNotebookTitleById(notebookId) {
    if (!notebookId) return "";
    const map = getChatNotebookMap();
    for (const key of Object.keys(map)) {
      const item = map[key];
      if (
        item &&
        item.notebookId === notebookId &&
        item.notebookTitle &&
        !GENERIC_TITLE_RE.test(item.notebookTitle)
      ) {
        return item.notebookTitle;
      }
    }
    return "";
  }

  function findNotebookTitleFromLink(notebookId) {
    if (!notebookId) return "";
    const anchors = Array.from(document.querySelectorAll('a[href*="/notebook/"]'));
    for (const a of anchors) {
      if (a.closest(`#${PANEL_ID}, #${MODAL_ID}`)) continue;
      try {
        const r = parseRoute(a.getAttribute("href"));
        if (r.notebookId !== notebookId || r.subItemId || r.hasItemParam) continue;
      } catch (_) {
        continue;
      }
      const text = getCleanTextWithoutIcons(a);
      if (
        text &&
        text.length <= 100 &&
        !/^(返回|back|notebook|笔记本|home|首页)$/i.test(text) &&
        !GENERIC_TITLE_RE.test(text)
      ) {
        return text;
      }
    }
    return "";
  }

  // 从当前页面主区域/顶栏的 DOM 面包屑识别所属笔记本（排除左侧全局导航栏）
  function detectNotebookFromDom() {
    const anchors = Array.from(document.querySelectorAll('a[href*="/notebook/"]'));
    for (const a of anchors) {
      if (!isElementVisible(a)) continue;
      if (
        a.closest(
          'nav, aside, [role="navigation"], bard-sidenav, side-navigation-content, [class*="sidenav"], user-query, model-response, chat-message, message-content, #nb-sync-drive-panel, #nb-sync-settings-modal'
        )
      ) {
        continue;
      }
      let url;
      try {
        url = new URL(a.getAttribute("href"), location.origin);
      } catch (_) {
        continue;
      }
      const { notebookId, subItemId, hasItemParam } = parseRoute(url.href);
      if (url.origin !== location.origin || !notebookId || subItemId || hasItemParam) continue;
      const rawText = getCleanTextWithoutIcons(a);
      const isGenericLink =
        !rawText ||
        rawText.length > 100 ||
        /^(返回|back|notebook|笔记本|home|首页)$/i.test(rawText) ||
        GENERIC_TITLE_RE.test(rawText);
      const notebookTitle = !isGenericLink
        ? rawText
        : findNotebookTitleFromLink(notebookId) ||
          findCachedNotebookTitleById(notebookId) ||
          `Notebook_${notebookId.slice(0, 8)}`;

      return { notebookId, notebookTitle };
    }
    return null;
  }

  // 在笔记本总览页监听点击主区域条目，仅在 6 秒内跳入具体对话时建立归属绑定（自动同步期间跳过）
  document.addEventListener(
    "click",
    (e) => {
      if (state.isSyncing) return;
      const route = parseRoute();
      if (!route.notebookId || route.subItemId || route.hasItemParam) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest(EXCLUDE_ANCESTOR_SELECTOR)) return;
      const item = findNotebookItems().find(it => it.el.contains(target));
      if (!item) return;

      const notebookTitle = getNotebookTitle(route.notebookId);
      const chatId = item.href && parseRoute(item.href).chatId;
      const entry = {
        notebookId: route.notebookId, notebookTitle, itemTitle: item.title,
        stableId: item.stableId, href: item.href
      };
      state.openNote = null;
      if (chatId) {
        saveChatNotebookEntries([{ ...entry, chatId }]);
        state.pendingNotebookClick = null;
        return;
      }
      state.pendingNotebookClick = {
        ...entry,
        clickedAt: Date.now()
      };
    },
    true
  );

  // 判断当前对话属于哪个笔记本，还是未放到笔记本的普通单条
  function resolveCurrentNotebookMembership(route = parseRoute()) {
    const pending = state.pendingNotebookClick;
    if (route.chatId && pending && !pending.href && Date.now() - pending.clickedAt <= 6000) {
      state.pendingNotebookClick = null;
      saveChatNotebookEntries([{ ...pending, chatId: route.chatId }]);
    }
    // 证据 1：URL 本身就在 /notebook/<id> 下
    if (route.notebookId) {
      const clicked = state.openNote?.entry;
      const fromIndex = (route.subItemId || route.hasItemParam) &&
        findCachedNotebookTitleById(route.notebookId);
      const title = (clicked?.notebookId === route.notebookId && clicked.notebookTitle) ||
        fromIndex || getNotebookTitle(route.notebookId);
      return {
        inNotebook: true,
        source: "url",
        notebookId: route.notebookId,
        notebookTitle: sanitizeFileName(title)
      };
    }

    // 证据 2：页面主区域/顶栏存在指向所属笔记本的面包屑链接
    const fromDom = detectNotebookFromDom();
    if (fromDom) {
      if (route.chatId) {
        saveChatNotebookEntries([
          {
            chatId: route.chatId,
            notebookId: fromDom.notebookId,
            notebookTitle: fromDom.notebookTitle
          }
        ]);
      }
      return {
        inNotebook: true,
        source: "dom",
        notebookId: fromDom.notebookId,
        notebookTitle: sanitizeFileName(fromDom.notebookTitle)
      };
    }

    // 证据 3：命中本地持久化的 chatId -> 笔记本索引表
    if (route.chatId) {
      const cached = getChatNotebookMap()[route.chatId];
      if (cached && cached.notebookId) {
        let resolvedTitle = cached.notebookTitle || "";
        if (!resolvedTitle || GENERIC_TITLE_RE.test(resolvedTitle)) {
          resolvedTitle =
            findNotebookTitleFromLink(cached.notebookId) ||
            findCachedNotebookTitleById(cached.notebookId) ||
            `Notebook_${cached.notebookId.slice(0, 8)}`;
        }
        return {
          inNotebook: true,
          source: "index",
          notebookId: cached.notebookId,
          notebookTitle: sanitizeFileName(resolvedTitle)
        };
      }
    }

    // 无归属证据 -> 普通单条对话（同步至 Gemini_Sync 根目录）
    return {
      inNotebook: false,
      source: "none",
      notebookId: null,
      notebookTitle: ""
    };
  }

  function buildTargetFolderPath(membership) {
    if (membership && membership.inNotebook && membership.notebookTitle) {
      return ["Notebook", sanitizeFileName(membership.notebookTitle)];
    }
    return [];
  }

  function formatDisplayTargetPath(folderPath) {
    return folderPath && folderPath.length > 0
      ? `Gemini_Sync/${folderPath.join("/")}`
      : "Gemini_Sync（根目录）";
  }

  function isNotebookAllowedByTargetIds(notebookId) {
    const { targetNotebookIds } = getConfig();
    if (targetNotebookIds.length === 0) return true;
    return Boolean(notebookId && targetNotebookIds.includes(notebookId));
  }

  function indexCurrentNotebookItems(notebookId, notebookTitle) {
    if (!notebookId) return;
    const items = findNotebookItems();
    const entries = [];
    for (const item of items) {
      if (!item.href) continue;
      try {
        const u = new URL(item.href, location.origin);
        const chatId = extractChatIdFromPath(u.pathname);
        if (chatId) {
          entries.push({ chatId, notebookId, notebookTitle, itemTitle: item.title });
        }
      } catch (_) {}
    }
    if (entries.length > 0) {
      saveChatNotebookEntries(entries);
    }
  }

  function getMainContainer() {
    return (
      document.querySelector("main") ||
      document.querySelector('[role="main"]') ||
      document.body
    );
  }

  function isVisuallyHidden(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (
      el.closest(
        ".cdk-visually-hidden, .sr-only, .visually-hidden, [aria-hidden='true']"
      )
    ) {
      return true;
    }
    const style = window.getComputedStyle(el);
    if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.clip === "rect(0px 0px 0px 0px)") {
      return true;
    }
    if (style.clipPath === "inset(50%)" || style.clipPath === "inset(100%)") {
      return true;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1 && style.overflow === "hidden") {
      return true;
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    if (isVisuallyHidden(el)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getCleanTextWithoutIcons(el) {
    if (!el) return "";
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.nodeValue || "");
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (tag === "MAT-ICON" || tag === "SVG" || tag === "SCRIPT" || tag === "STYLE") {
        return;
      }
      if (node !== el) {
        if (tag === "BUTTON") return;
        const role = (node.getAttribute("role") || "").toLowerCase();
        if (role === "button" || role === "menuitem" || role === "menu" || role === "toolbar") {
          return;
        }
      }
      const cls = typeof node.className === "string" ? node.className : "";
      if (
        /\b(google-symbols|material-icons|material-symbols|cdk-visually-hidden|sr-only|visually-hidden)\b/.test(
          cls
        )
      ) {
        return;
      }
      if (node.getAttribute("aria-hidden") === "true") return;
      for (const child of node.childNodes) {
        walk(child);
      }
    };
    walk(el);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function dedupeNestedElements(elements) {
    const arr = Array.from(elements);
    return arr.filter((el) => !arr.some((other) => other !== el && other.contains(el)));
  }

  // ===================== 标题获取 =====================
  const GENERIC_TITLE_RE =
    /^(google gemini|gemini|gemini notebook|notebooklm|与\s*gemini\s*对话|chat\s+with\s+gemini|新对话|new chat|untitled notebook|未命名笔记本|笔记本|notebook|对话|chats?|来源|sources?|文件|files?|工作室|studio|首页|home)$/i;

  function cleanDocTitle() {
    return (document.title || "")
      .replace(/^(?:Google Gemini|Gemini Notebook|NotebookLM|Gemini)\s+[-–—|]\s+/i, "")
      .replace(/\s*[-–—|]\s*(Google Gemini|Gemini Notebook|NotebookLM|Gemini|与\s*Gemini\s*对话|Chat with Gemini)\s*$/i, "")
      .trim();
  }

  const NOTE_EDITOR_SELECTOR = 'note-editor, .note-editor, [data-test-id*="note-editor"], [data-test-id*="artifact-viewer"], [class*="note-detail"]';
  const NOTE_BODY_SELECTOR = '[data-test-id*="note-content"], [data-test-id*="artifact-content"], [data-test-id*="source-content"], .note-content';
  const EDITOR_TEXT_SELECTOR = NOTE_BODY_SELECTOR + ", .ql-editor, .ProseMirror";
  const NOTE_TITLE_SELECTOR = '[data-test-id="note-title"], [data-testid="note-title"], .note-title, .artifact-title, [data-test-id="artifact-title"], input[aria-label*="标题"], input[aria-label*="title" i], textarea[aria-label*="标题"], textarea[aria-label*="title" i]';
  const OUTSIDE_NOTEBOOK_TITLE = `${NOTE_EDITOR_SELECTOR}, ${EDITOR_TEXT_SELECTOR}, [role="dialog"], #${PANEL_ID}, #${MODAL_ID}, user-query, model-response, chat-message, article, [role="article"]`;

  const TRAILING_ACTION_LABEL_RE =
    /\s+(?:添加来源|添加笔记|添加文件|新建对话|新对话|分享|共享|设置|更多|编辑|add sources?|add notes?|add files?|new chat|share|settings|more|edit)$/i;

  function cleanNotebookTitleText(raw) {
    let text = String(raw || "").replace(/\s+/g, " ").trim();
    // 去除标题栏中紧邻的动作按钮文字（如“添加来源”）。
    while (TRAILING_ACTION_LABEL_RE.test(text)) {
      text = text.replace(TRAILING_ACTION_LABEL_RE, "").trim();
    }
    return text;
  }

  function getNotebookTitle(notebookId) {
    const main = getMainContainer();

    // 1. 优先读取明确的笔记本标题输入框
    const inputSelectors = [
      'input[aria-label*="标题"]',
      'input[aria-label*="title" i]',
      'input[aria-label*="Notebook" i]',
      'textarea[aria-label*="标题"]',
      'textarea[aria-label*="title" i]'
    ];
    for (const sel of inputSelectors) {
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        if (!isElementVisible(el) || el.closest(OUTSIDE_NOTEBOOK_TITLE)) continue;
        if (/笔记标题|(?:note|artifact) title/i.test(el.getAttribute("aria-label") || "")) continue;
        const text = cleanNotebookTitleText(el.value || "");
        if (text && text.length <= 120 && !GENERIC_TITLE_RE.test(text)) return text;
      }
    }

    // 2. 遍历 <main> 中所有可见的一级标题（跳过 .cdk-visually-hidden 的“与 Gemini 对话”与对话消息内标题）
    const h1Els = Array.from(main.querySelectorAll('h1, [role="heading"][aria-level="1"]'));
    for (const el of h1Els) {
      if (!isElementVisible(el)) continue;
      if (el.closest(OUTSIDE_NOTEBOOK_TITLE)) continue;
      const text = cleanNotebookTitleText(getCleanTextWithoutIcons(el));
      if (text && text.length <= 120 && !GENERIC_TITLE_RE.test(text)) return text;
    }

    // 3. 读取专用标题叶子节点（排除包含操作按钮的外层 container/row/bar/header 容器）
    const titleNodeSelectors = [
      '[data-test-id*="notebook-title"]',
      '[data-test-id*="project-title"]',
      '[class*="notebook-title"]',
      '[class*="project-title"]',
      '[class*="folder-title"]'
    ];
    for (const sel of titleNodeSelectors) {
      const visible = Array.from(document.querySelectorAll(sel)).filter(
        (el) => isElementVisible(el) && !el.closest(OUTSIDE_NOTEBOOK_TITLE)
      );
      // 优先最内层叶子节点，避免外层容器把“添加来源”等旁侧按钮文字拼进来
      const innermost = dedupeKeepInnermost(visible);
      for (const el of innermost) {
        const sig = `${typeof el.className === "string" ? el.className : ""} ${
          el.getAttribute("data-test-id") || ""
        }`.toLowerCase();
        if (/\b(container|wrapper|bar|row|header|actions)\b/.test(sig)) {
          const innerHeading = el.querySelector('h1, h2, h3, [role="heading"], input, textarea');
          if (innerHeading && isElementVisible(innerHeading)) {
            const innerText = cleanNotebookTitleText(
              "value" in innerHeading && innerHeading.value
                ? innerHeading.value
                : getCleanTextWithoutIcons(innerHeading)
            );
            if (innerText && innerText.length <= 120 && !GENERIC_TITLE_RE.test(innerText)) {
              return innerText;
            }
          }
          continue;
        }
        const text = cleanNotebookTitleText(
          "value" in el && el.value ? String(el.value) : getCleanTextWithoutIcons(el)
        );
        if (text && text.length <= 120 && !GENERIC_TITLE_RE.test(text)) return text;
      }
    }

    // 4. 回退读取左侧栏/页面中精确指向当前 notebookId 的链接文字（最干净，不含“添加来源”等顶栏按钮）
    const fromLink = cleanNotebookTitleText(findNotebookTitleFromLink(notebookId));
    if (fromLink && !GENERIC_TITLE_RE.test(fromLink)) return fromLink;

    // 5. 回退读取 <main> 中的二级标题
    const h2Els = Array.from(main.querySelectorAll('h2, [role="heading"][aria-level="2"]'));
    for (const el of h2Els) {
      if (!isElementVisible(el)) continue;
      if (el.closest(OUTSIDE_NOTEBOOK_TITLE)) continue;
      const text = cleanNotebookTitleText(getCleanTextWithoutIcons(el));
      if (text && text.length <= 120 && !GENERIC_TITLE_RE.test(text)) return text;
    }

    // 6. 回退读取 document.title 或历史缓存
    const fromDoc = cleanNotebookTitleText(cleanDocTitle());
    if (fromDoc && !GENERIC_TITLE_RE.test(fromDoc)) return fromDoc;

    const fromCache = cleanNotebookTitleText(findCachedNotebookTitleById(notebookId));
    if (fromCache && !GENERIC_TITLE_RE.test(fromCache)) return fromCache;

    return `Notebook_${(notebookId || "unknown").slice(0, 8)}`;
  }

  function sameItemRoute(current, target) {
    if (current.host !== target.host) return false;
    if (target.chatId) return current.chatId === target.chatId;
    if (!target.notebookId || current.notebookId !== target.notebookId) return false;
    return Boolean(target.subItemId || target.itemParamId) &&
      current.subItemId === target.subItemId && current.itemParamId === target.itemParamId;
  }

  function findLinkedItemTitle(route) {
    if (!route.chatId && !route.subItemId && !route.itemParamId) return "";
    const links = document.querySelectorAll('a[href], [data-conversation-id], [data-chat-id], [data-note-id]');
    for (const el of links) {
      if (el.closest(OUTSIDE_NOTEBOOK_TITLE) || el.querySelector("user-query, model-response, chat-message")) continue;
      if (el.matches("a[href]")) {
        if (!isMatchingLink(el, route)) continue;
      } else {
        const id = el.getAttribute("data-conversation-id") || el.getAttribute("data-chat-id") ||
          el.getAttribute("data-note-id");
        if (!id || id !== (route.chatId || route.subItemId || route.itemParamId)) continue;
      }
      const title = extractItemTitle(el);
      if (title && !GENERIC_TITLE_RE.test(title) && !IGNORE_ITEM_TEXT_RE.test(title)) return title;
    }
    return "";
  }

  function isMatchingLink(el, route) {
    try {
      return sameItemRoute(route, parseRoute(el.getAttribute("href")));
    } catch (_) {
      return false;
    }
  }

  function getNoteTitle(root) {
    const scope = root.closest('[role="dialog"]') || root.closest(NOTE_EDITOR_SELECTOR) ||
      root.closest("article, [role='article']") || root;
    if (scope === root && root.matches(NOTE_BODY_SELECTOR)) {
      // 编辑器标题输入框可能与正文并列，只接受相邻的明确标题字段。
      const sibling = root.previousElementSibling;
      const field = sibling?.matches(NOTE_TITLE_SELECTOR) ? sibling : sibling?.querySelector(NOTE_TITLE_SELECTOR);
      if (field && isElementVisible(field)) {
        const text = (field.value || getCleanTextWithoutIcons(field)).trim();
        if (text && !GENERIC_TITLE_RE.test(text)) return text;
      }
    }
    for (const selector of [NOTE_TITLE_SELECTOR, 'header h1, header h2, h1, h2, [role="heading"]']) {
      for (const el of scope.querySelectorAll(selector)) {
        if (!isElementVisible(el) || el.closest(EDITOR_TEXT_SELECTOR)) continue;
        const title = (el.value || el.querySelector("input, textarea")?.value || getCleanTextWithoutIcons(el)).trim();
        if (title && !GENERIC_TITLE_RE.test(title)) return title;
      }
    }
    return "";
  }

  // 无独立链接的卡片只在它刚打开的详情面板内复用标题，关闭面板后即失效。
  function selectedNoteEntry(route, root) {
    if (state.openNote?.root !== root || state.openNote?.href !== route.href) state.openNote = null;
    const pending = state.pendingNotebookClick;
    if (root && pending && route.notebookId === pending.notebookId && Date.now() - pending.clickedAt <= 6000 &&
        (!pending.href || sameItemRoute(route, parseRoute(pending.href)) || !route.hasItemParam && !route.subItemId)) {
      state.openNote = { root, href: route.href, entry: pending };
      state.pendingNotebookClick = null;
    }
    return state.openNote?.entry;
  }

  function getConversationTitle({ route, membership, turns, noteRoot, bodyMd, itemTitle, images }) {
    const notebookName = membership.notebookTitle;
    const usable = text => text && !GENERIC_TITLE_RE.test(text) &&
      (!notebookName || sanitizeFileName(text) !== notebookName);
    if (noteRoot) {
      const noteTitle = getNoteTitle(noteRoot);
      if (noteTitle) return noteTitle;
    }
    if (itemTitle && !GENERIC_TITLE_RE.test(itemTitle)) return itemTitle;
    // 同一 URL 下的抽屉和笔记本主对话不能借用背景页面的标题。
    if (route.notebookId && !route.chatId && !route.subItemId && !route.hasItemParam) {
      if (!noteRoot) return "笔记本主对话";
    } else if (!noteRoot || !route.chatId) {
      const linked = findLinkedItemTitle(route);
      if (linked) return linked;
      const indexed = route.chatId && getChatNotebookMap()[route.chatId]?.itemTitle;
      if (indexed && !GENERIC_TITLE_RE.test(indexed)) return indexed;
      const docTitle = cleanDocTitle();
      if (usable(docTitle)) return docTitle;
      if (!noteRoot) {
        const selectors = [
          '[aria-current="page"], .conversation[aria-selected="true"], .conversation.selected, .conversation.active',
          'header .conversation-title, [role="banner"] [data-test-id="conversation-title"], main > .conversation-title, main > [data-test-id="conversation-title"], main h1, [role="main"] h1'
        ];
        for (const selector of selectors) {
          for (const el of document.querySelectorAll(selector)) {
            if (!isElementVisible(el) || el.closest(OUTSIDE_NOTEBOOK_TITLE)) continue;
            if (el.closest('[role="listitem"], .conversation-item, [data-test-id="conversation-item"]') &&
                !el.closest('[aria-current="page"], [aria-selected="true"], .selected, .active')) continue;
            const a = el.closest("a[href]") || el.querySelector("a[href]");
            if (a && !isMatchingLink(a, route)) continue;
            if (!a && el.closest("nav, aside, [role='navigation'], bard-sidenav") &&
                !el.matches(".conversation, .conversation-title") && !el.querySelector(".conversation-title")) continue;
            const title = extractItemTitle(el);
            if (usable(title) && title.length <= 120) return title;
          }
        }
      }
    }
    const textOnly = value => value.replace(images.pattern, "").trim();
    const text = noteRoot ? textOnly(bodyMd) :
      turns.filter(t => t.role === "user").map(t => textOnly(t.text)).find(Boolean);
    const firstLine = (text || "").split("\n").find(line => line.trim());
    if (firstLine) return firstLine.trim().replace(/^#{1,6}\s+/, "").slice(0, 80);
    const id = route.chatId || route.subItemId || route.itemParamId || route.notebookId || "current";
    return `${noteRoot ? "Note" : "Chat"}_${id.slice(0, 8)}`;
  }

  // ===================== 图文提取 =====================
  const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
  const IMAGE_ELEMENTS = 'img, canvas, [style*="background-image"], [role="img"][style*="background"]';
  // body 上也可能有 enable-mweb-header-mavatar 等功能标记。仅匹配实际头像组件。
  const IMAGE_UI = [
    "mat-icon", "svg", "message-actions", "response-footer", "model-thoughts", "thinking-overlay",
    "user-avatar", "bard-avatar", "model-avatar", "profile-avatar", ".avatar", ".avatar-container",
    ".avatar-image", ".user-avatar", ".model-avatar", ".profile-avatar", ".mavatar", '[data-test-id="avatar"]',
    ".google-symbols", ".material-icons", ".emoji", ".file-icon", ".favicon", ".favicon-container", ".file-type-icon",
    '[role="toolbar"]', '[role="menu"]', '[role="tooltip"]', ".buttons-container", ".response-actions",
    ".cdk-visually-hidden", ".sr-only", ".visually-hidden", "[hidden]", "rich-textarea"
  ].join(", ");

  function imageSources(el) {
    const urls = new Set();
    const add = raw => {
      if (!raw) return;
      try {
        const url = new URL(raw, location.href);
        if (url.protocol === "https:" || url.protocol === "blob:" || /^data:image\//i.test(raw)) urls.add(url.href);
      } catch (_) {}
    };
    const parent = el.closest("[data-original-src], [data-original-url], [data-full-src], [data-download-url], [data-full-size-url]");
    for (const node of new Set([el, parent])) {
      if (!node) continue;
      for (const attr of ["data-original-src", "data-original-url", "data-full-src", "data-full-size-url", "data-download-url", "data-original"]) {
        add(node.getAttribute(attr));
      }
    }
    const link = el.closest("a[href]");
    if (link && (link.hasAttribute("download") || /\.(png|jpe?g|gif|webp|avif)([?#]|$)/i.test(link.href) ||
        /(^|\.)googleusercontent\.com$/i.test(link.hostname))) add(link.href);
    const background = el.tagName !== "IMG" &&
      getComputedStyle(el).backgroundImage.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
    const src = el.currentSrc || el.getAttribute("src") || background;
    for (const candidate of [el.getAttribute("data-src"), src]) {
      if (!candidate || !/^https:\/\/[\w.-]+\.googleusercontent\.com\//i.test(candidate)) continue;
      // 只替换已识别的 Google 图片尺寸参数，保留原网址作回退。
      const full = candidate.replace(/=(?:w|s)\d+(?:-[\w-]+)?(?=[?#]|$)/i, "=s0");
      if (full !== candidate) add(full);
    }
    if (el.srcset && !el.srcset.includes("data:")) {
      const variants = el.srcset.split(",").map(part => part.trim().split(/\s+/));
      variants.sort((a, b) => (parseFloat(b[1]) || 1) - (parseFloat(a[1]) || 1));
      add(variants[0][0]);
    }
    add(el.getAttribute("data-src"));
    add(src);
    add(el.getAttribute("src"));
    return Array.from(urls);
  }

  function readImageUrl(url) {
    const host = new URL(url).hostname;
    if (/(^|\.)(googleusercontent|gstatic)\.com$/i.test(host)) {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: "GET", url, responseType: "arraybuffer", timeout: 15000,
          anonymous: /(^|\.)gstatic\.com$/i.test(host),
          onload: res => res.status >= 200 && res.status < 300 && res.response
            ? resolve(new Blob([res.response])) : reject(new Error("图片不可用")),
          onerror: () => reject(new Error("图片请求失败")),
          ontimeout: () => reject(new Error("图片请求超时")),
          onabort: () => reject(new Error("图片请求取消"))
        });
      });
    }
    return fetch(url, {
      credentials: "same-origin", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15000)
    }).then(res => {
      if (!res.ok) throw new Error("图片不可用");
      return res.blob();
    });
  }

  function renderedImage(el) {
    return new Promise((resolve, reject) => {
      let canvas = el;
      if (el.tagName === "IMG") {
        if (!el.naturalWidth || !el.naturalHeight || el.naturalWidth * el.naturalHeight > 32000000) {
          return reject(new Error("无可用预览"));
        }
        canvas = document.createElement("canvas");
        canvas.width = el.naturalWidth;
        canvas.height = el.naturalHeight;
        canvas.getContext("2d").drawImage(el, 0, 0);
      }
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("预览不可读")), "image/png");
    });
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
      try {
        const blob = url === ref.blobUrl ? await ref.snapshot : await readImageUrl(url);
        return await imageBytes(blob);
      } catch (_) {}
    }
    try {
      if (ref.el.tagName === "CANVAS") return await imageBytes(await ref.snapshot);
      // 虚拟滚动可能已把同一个 img 复用于另一条消息。
      if (ref.el.tagName !== "IMG" || !ref.urls.includes(ref.el.currentSrc || ref.el.src)) return null;
      return await imageBytes(await renderedImage(ref.el));
    } catch (_) {
      return null;
    }
  }

  // 每篇笔记使用独立的占位符。滚动快照复用标识，最后只处理合并后仍在正文中的图片。
  function createImageCollector() {
    const refs = new Map();
    const keys = new Map();
    const canvases = new WeakMap();
    const prefix = "\uE000" + crypto.randomUUID() + ":";
    const pattern = new RegExp(prefix + "\\d+\uE001", "g");
    function mark(el) {
      if (el.closest(IMAGE_UI) || (!el.matches("img, canvas") && el.querySelector("img, canvas"))) return "";
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0" || !el.getClientRects().length) return "";
      const rect = el.getBoundingClientRect();
      if (rect.width && rect.height && rect.width <= 32 && rect.height <= 32 &&
          !(el.naturalWidth > 32 || el.naturalHeight > 32) &&
          !el.closest(".file-preview-container, generated-image, [data-test-id*='image'], [data-test-id='uploaded-img']")) return "";
      const urls = imageSources(el);
      const canvas = el.tagName === "CANVAS";
      if (!urls.length && !canvas && el.tagName !== "IMG") return "";
      const label = el.getAttribute("alt") || el.getAttribute("aria-label");
      const alt = (label && !/^(?:blob:|data:|https?:)/i.test(label) ? label : "图片")
        .replace(/\s+/g, " ").trim().slice(0, 160).replace(/[\\[\]|]/g, "\\$&");
      const key = JSON.stringify([urls, alt]);
      const existing = canvas ? canvases.get(el) : keys.get(key);
      if (existing) return existing;
      const marker = prefix + refs.size + "\uE001";
      const blobUrl = urls.find(url => url.startsWith("blob:"));
      // 虚拟列表回收节点后 blob: 地址可能立即失效。
      const snapshot = canvas ? renderedImage(el) : blobUrl ? readImageUrl(blobUrl) : null;
      refs.set(marker, { el, alt, urls, blobUrl, snapshot: snapshot?.catch(() => null) });
      if (canvas) canvases.set(el, marker);
      else keys.set(key, marker);
      return marker;
    }
    function onlyImages(root) {
      return Array.from(root.querySelectorAll(IMAGE_ELEMENTS), mark).filter(Boolean).join("\n");
    }
    return { mark, onlyImages, refs, prefix, pattern };
  }

  // ===================== HTML 转干净 Markdown 与纯文本提取 =====================
  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "SVG",
    "MAT-ICON",
    "BUTTON",
    "INPUT",
    "TEXTAREA",
    "RICH-TEXTAREA",
    "MESSAGE-ACTIONS",
    "RESPONSE-FOOTER",
    "TTS-CONTROL",
    "FEEDBACK-BUTTONS"
  ]);

  const SR_LABEL_LINE_RE = /^(you said|gemini said|你说|gemini\s*说)\s*[:：]?$/i;
  const QUERY_BODY_SELECTOR = '.query-text, .query-text-line, .user-query-text, [data-test-id="user-query-content"], [data-message-text]';

  function shouldSkipNode(el, userText = false) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.id === PANEL_ID || el.id === MODAL_ID) return true;
    if (SKIP_TAGS.has(el.tagName.toUpperCase()) &&
        !(userText && el.tagName === "BUTTON" && el.querySelector(QUERY_BODY_SELECTOR))) return true;

    const tagLower = el.tagName.toLowerCase();
    if (!INCLUDE_THINKING && (tagLower === "model-thoughts" || tagLower.includes("thought"))) {
      return true;
    }

    // aria-hidden 也可能用于屏幕可见的折叠提问；仍过滤图标、操作区和 CSS 隐藏节点。
    if (el.getAttribute("aria-hidden") === "true" &&
        !(userText && (el.closest(QUERY_BODY_SELECTOR) || el.querySelector(QUERY_BODY_SELECTOR)))) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    // 注意：不能一刀切跳过 role="button"，Gemini 的可折叠用户提问气泡和回复内可点击芯片/引用常带 role="button"
    if (role === "toolbar" || role === "menu" || role === "tooltip") {
      return true;
    }

    const cls = typeof el.className === "string" ? el.className : "";
    if (
      /\b(material-icons|google-symbols|mat-icon|visually-hidden|cdk-visually-hidden|sr-only|code-block-decoration|buttons-container|response-actions|message-actions|edit-button|copy-button|expand-button)\b/i.test(
        cls
      )
    ) {
      return true;
    }

    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return true;

    return false;
  }

  function extractMathMarkdown(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
    const tag = node.tagName.toLowerCase();
    const cls = typeof node.className === "string" ? node.className : "";
    const dataMath = node.getAttribute("data-math");
    const isMathEl =
      dataMath !== null ||
      tag === "math-inline" ||
      tag === "math-block" ||
      /\b(math-inline|math-block|katex|katex-display)\b/.test(cls);
    if (!isMathEl) return null;

    let latex = (dataMath || "").trim();
    if (!latex && node.querySelector) {
      const ann = node.querySelector('annotation[encoding="application/x-tex"], annotation');
      if (ann) latex = (ann.textContent || "").trim();
    }
    if (!latex) return null;

    const isBlock =
      tag === "math-block" ||
      /\b(math-block|katex-display)\b/.test(cls) ||
      window.getComputedStyle(node).display === "block";
    return isBlock ? `\n\n$$\n${latex}\n$$\n\n` : `$${latex}$`;
  }

  function extractFilteredText(node, images) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.nodeValue || "").replace(/\u00A0/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const mathMd = extractMathMarkdown(node);
    if (mathMd !== null) return mathMd;

    if (images && node.matches("img, canvas")) return images.mark(node);
    const background = images && node.matches(IMAGE_ELEMENTS) ? images.mark(node) : "";
    if (images && node.matches(".file-preview-container, button, [role='button']") &&
        !node.matches("user-query, user-query-content, .query-content, .user-query-bubble-with-background") &&
        !node.matches(QUERY_BODY_SELECTOR) && !node.querySelector(QUERY_BODY_SELECTOR)) {
      const pictures = background + images.onlyImages(node);
      return pictures ? "\n" + pictures + "\n" : "";
    }
    if (shouldSkipNode(node, true)) return "";
    if (node.getAttribute("contenteditable") === "true") return "";
    if (node.matches("prompt-copy-button, prompt-edit-button, .file-preview-container, time, [role='tooltip']")) return "";
    if (node.matches('[role="button"]') && !node.closest(QUERY_BODY_SELECTOR) &&
        !node.querySelector(QUERY_BODY_SELECTOR) && !node.matches("user-query, user-query-content, .query-content, .user-query-bubble-with-background")) return "";

    const tag = node.tagName;
    if (tag === "BR") return "\n";
    if (tag === "PRE") {
      const code = (node.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
      return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "";
    }

    let inner = background;
    const children =
      node.childNodes && node.childNodes.length > 0
        ? node.childNodes
        : node.shadowRoot
          ? node.shadowRoot.childNodes
          : [];
    for (const child of children) {
      inner += extractFilteredText(child, images);
    }

    const trimmed = inner.trim();
    if (!trimmed) return "";

    if (node.matches('h1, h2, h3, h4, h5, h6, [role="heading"]') &&
        !node.closest(QUERY_BODY_SELECTOR) && SR_LABEL_LINE_RE.test(trimmed)) {
      return "";
    }

    const display = window.getComputedStyle(node).display;
    if (
      tag === "P" ||
      node.matches(QUERY_BODY_SELECTOR) ||
      tag === "DIV" ||
      tag === "LI" ||
      display === "block" ||
      display === "flex" ||
      display === "grid" ||
      display === "list-item"
    ) {
      return `\n${inner}\n`;
    }
    return inner;
  }

  function extractCodeBlockMarkdown(el) {
    const langEl = el.querySelector(
      ".code-block-decoration span, [class*='language-label'], .code-header span"
    );
    let lang = (langEl ? langEl.textContent : "").trim().toLowerCase();
    if (!/^[a-z0-9_+#.-]{1,20}$/.test(lang)) lang = "";

    const codeEl = el.querySelector("pre code") || el.querySelector("pre") || el;
    if (!lang && codeEl.className) {
      const m = String(codeEl.className).match(/language-([a-z0-9_+#.-]+)/i);
      if (m) lang = m[1].toLowerCase();
    }
    const rawCode = (codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
    return `\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
  }

  function tableToMarkdown(tableEl, images) {
    const rows = Array.from(tableEl.querySelectorAll("tr"))
      .map((tr) =>
        Array.from(tr.children)
          .filter((cell) => cell.tagName === "TH" || cell.tagName === "TD")
          .map((cell) =>
            domToMarkdown(cell, 0, images)
              .replace(/\n+/g, " ")
              .replace(/\|/g, "\\|")
              .trim()
          )
      )
      .filter((r) => r.length > 0);

    if (rows.length === 0) return "";
    const colCount = Math.max(...rows.map((r) => r.length));
    const padRow = (r) => {
      const copy = r.slice();
      while (copy.length < colCount) copy.push("");
      return `| ${copy.join(" | ")} |`;
    };
    const header = padRow(rows[0]);
    const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
    const body = rows.slice(1).map(padRow);
    return `\n\n${[header, sep, ...body].join("\n")}\n\n`;
  }

  function domToMarkdown(node, listDepth = 0, images) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.nodeValue || "").replace(/\u00A0/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const mathMd = extractMathMarkdown(node);
    if (mathMd !== null) return mathMd;

    if (images && node.matches("img, canvas")) return images.mark(node);
    const background = images && node.matches(IMAGE_ELEMENTS) ? images.mark(node) : "";
    if (images && node.tagName === "BUTTON") return background + images.onlyImages(node);
    if (shouldSkipNode(node)) return "";

    const tag = node.tagName;

    if (
      tag === "CODE-BLOCK" ||
      (node.classList && node.classList.contains("code-block") && node.querySelector("pre"))
    ) {
      return extractCodeBlockMarkdown(node);
    }
    if (tag === "PRE") {
      return extractCodeBlockMarkdown(node);
    }
    if (tag === "CODE") {
      const code = (node.textContent || "").trim();
      return code ? `\`${code.replace(/`/g, "\\`")}\`` : "";
    }
    if (tag === "TABLE") {
      return tableToMarkdown(node, images);
    }
    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n\n---\n\n";

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = childrenToMarkdown(node, listDepth, images).replace(/\s+/g, " ").trim();
      return text ? `\n\n${"#".repeat(Math.min(6, level + 1))} ${text}\n\n` : "";
    }

    if (tag === "STRONG" || tag === "B") {
      const text = childrenToMarkdown(node, listDepth, images).trim();
      return text ? `**${text}**` : "";
    }
    if (tag === "EM" || tag === "I") {
      const text = childrenToMarkdown(node, listDepth, images).trim();
      return text ? `*${text}*` : "";
    }
    if (tag === "A") {
      const text = childrenToMarkdown(node, listDepth, images).trim();
      const href = node.getAttribute("href");
      if (images && text.includes(images.prefix)) return text;
      if (!text) return "";
      if (!href || href.startsWith("javascript:") || href.startsWith("#")) return text;
      try {
        const absHref = new URL(href, location.origin).href;
        return `[${text}](${absHref})`;
      } catch (_) {
        return text;
      }
    }
    if (tag === "BLOCKQUOTE") {
      const text = childrenToMarkdown(node, listDepth, images).trim();
      if (!text) return "";
      return (
        "\n\n" +
        text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n") +
        "\n\n"
      );
    }
    if (tag === "UL" || tag === "OL") {
      const items = Array.from(node.children).filter((c) => c.tagName === "LI");
      if (items.length === 0) {
        return childrenToMarkdown(node, listDepth, images);
      }
      const indent = "  ".repeat(listDepth);
      const lines = items
        .map((li, idx) => {
          const content = childrenToMarkdown(li, listDepth + 1, images).trim();
          if (!content) return "";
          const bullet = tag === "OL" ? `${idx + 1}. ` : "- ";
          const formatted = content.replace(/\n/g, `\n${indent}  `);
          return `${indent}${bullet}${formatted}`;
        })
        .filter(Boolean);
      return lines.length ? `\n${lines.join("\n")}\n` : "";
    }
    if (tag === "P") {
      const text = childrenToMarkdown(node, listDepth, images).trim();
      return text ? `\n\n${text}\n\n` : "";
    }

    const inner = background + childrenToMarkdown(node, listDepth, images);
    const display = window.getComputedStyle(node).display;
    if (display === "block" || display === "flex" || display === "grid") {
      return inner.trim() ? `\n${inner}\n` : "";
    }
    return inner;
  }

  function childrenToMarkdown(el, listDepth, images) {
    let out = "";
    const children =
      el.childNodes && el.childNodes.length > 0
        ? el.childNodes
        : el.shadowRoot
          ? el.shadowRoot.childNodes
          : [];
    for (const child of children) {
      out += domToMarkdown(child, listDepth, images);
    }
    return out;
  }

  function normalizeMarkdown(md) {
    return (md || "")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // ===================== 对话轮次提取与滚动加载 =====================
  function sortByDocumentOrder(elements) {
    return elements.slice().sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
  }

  function findConversationTurnElements(root = getMainContainer()) {
    if (!root) return [];

    // 优先收集原子级（单方发言）节点，避免把“用户+AI问答对”外层容器当成一条消息
    const atomicSelector = [
      "user-query",
      "user-query-content",
      "model-response",
      '[data-test-id="user-query"]',
      '[data-test-id="model-response"]',
      '[data-testid="user-query"]',
      '[data-testid="model-response"]',
      ".from-user-container",
      ".to-user-container",
      '[data-message-author-role="user"]',
      '[data-message-author-role="model"]',
      '[data-message-author-role="assistant"]',
      '[data-sender="user"]',
      '[data-sender="model"]',
      '[data-sender="assistant"]',
      '[class*="user-message"]',
      '[class*="model-message"]'
    ].join(", ");

    const atomicNodes = Array.from(root.querySelectorAll(atomicSelector)).filter((el) => {
      if (el.closest(`#${PANEL_ID}, #${MODAL_ID}`)) return false;
      if (isElementVisible(el)) return true;
      // display:contents 的自定义标签没有自身矩形，改检查正文是否实际渲染。
      return !isVisuallyHidden(el) &&
        Array.from(el.querySelectorAll(QUERY_BODY_SELECTOR + ", message-content")).some(isElementVisible);
    });

    const genericChatMessages = Array.from(root.querySelectorAll("chat-message")).filter(
      (el) =>
        isElementVisible(el) &&
        !el.closest(`#${PANEL_ID}, #${MODAL_ID}`) &&
        !atomicNodes.some((child) => child !== el && el.contains(child))
    );

    const combined = dedupeNestedElements([...atomicNodes, ...genericChatMessages]);
    return sortByDocumentOrder(combined);
  }

  function detectTurnRole(el) {
    const tag = el.tagName.toLowerCase();
    const authorAttr = (
      el.getAttribute("data-message-author-role") ||
      el.getAttribute("data-sender") ||
      ""
    ).toLowerCase();
    const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
    const testId = (
      el.getAttribute("data-test-id") ||
      el.getAttribute("data-testid") ||
      ""
    ).toLowerCase();
    const selfSig = `${tag} ${cls} ${testId}`;

    if (
      tag === "user-query" ||
      authorAttr === "user" ||
      authorAttr === "human" ||
      /\b(from-user|from-user-container|user-query|user-message|human-message)\b/.test(selfSig)
    ) {
      return "user";
    }

    if (
      tag === "model-response" ||
      authorAttr === "model" ||
      authorAttr === "assistant" ||
      /\b(to-user|to-user-container|model-response|model-message|assistant-message)\b/.test(selfSig)
    ) {
      return "assistant";
    }

    // 仅当后代明确只含单一角色标记时再参考后代，防止问答组合容器被误判
    const hasUserChild = Boolean(
      el.querySelector &&
        el.querySelector(
          "user-query, .from-user-container, [data-sender='user'], [data-message-author-role='user']"
        )
    );
    const hasModelChild = Boolean(
      el.querySelector &&
        el.querySelector(
          "model-response, .to-user-container, [data-sender='model'], [data-sender='assistant'], [data-message-author-role='model'], [data-message-author-role='assistant']"
        )
    );
    if (hasUserChild && !hasModelChild) return "user";
    if (hasModelChild && !hasUserChild) return "assistant";

    return "unknown";
  }

  function extractUserText(el, images) {
    // 首行可能是裸文本、普通段落，只有后续行带 .query-text-line。
    // 按 DOM 顺序遍历整条提问一次，避免漏掉兄弟节点或重复拼接嵌套容器。
    let text = normalizeMarkdown(extractFilteredText(el, images));
    // Gemini 同时提供可见的 aria-hidden 提问和完整的读屏标题。只在正文为空时使用后者。
    const plain = images ? text.replace(images.pattern, "").trim() : text;
    if (!plain) {
      const label = el.querySelector(".screen-reader-user-query-label");
      const fallback = label?.textContent?.trim().replace(/^(?:你说|you said)(?:\s*[:：]\s*|\s+|$)/i, "");
      if (fallback) text = normalizeMarkdown([text, fallback].filter(Boolean).join("\n\n"));
    }
    return text;
  }

  function extractAssistantMarkdown(el, images) {
    const selectorTiers = [
      ["message-content"],
      [".model-response-text", ".markdown-main-panel"],
      [".message-text-content", ".markdown"]
    ];

    for (const tier of selectorTiers) {
      const matched = dedupeNestedElements(
        Array.from(el.querySelectorAll(tier.join(", "))).filter(
          (node) => isElementVisible(node) && !shouldSkipNode(node)
        )
      );
      if (matched.length > 0) {
        // Gemini 生成图也会放在两个 message-content 之间，按实际位置插回正文。
        const outside = images ? Array.from(el.querySelectorAll(IMAGE_ELEMENTS)).filter(
          node => !matched.some(root => root.contains(node) || node.contains(root))
        ) : [];
        const parts = sortByDocumentOrder([...matched, ...outside])
          .map(node => matched.includes(node) ? normalizeMarkdown(domToMarkdown(node, 0, images)) : images.mark(node))
          .filter(Boolean);
        if (parts.length > 0) {
          return parts.join("\n\n");
        }
      }
    }

    return normalizeMarkdown(domToMarkdown(el, 0, images));
  }

  function getTurnStableId(el) {
    const ownId =
      el.getAttribute("data-turn-id") ||
      el.getAttribute("data-message-id") ||
      el.getAttribute("data-index") ||
      el.id;
    if (ownId) return ownId;
    const container = el.closest(".conversation-container, [data-turn-id], [data-message-id]");
    if (container) {
      const cid =
        container.getAttribute("data-turn-id") ||
        container.getAttribute("data-message-id") ||
        container.id;
      if (cid) return `${cid}::${detectTurnRole(el)}`;
    }
    return null;
  }

  function parseTurnElement(el, images) {
    const role = detectTurnRole(el);
    const stableId = getTurnStableId(el);
    const text = role === "user" ? extractUserText(el, images) : extractAssistantMarkdown(el, images);
    return {
      role: role === "unknown" ? "assistant" : role,
      rawRole: role,
      stableId,
      text
    };
  }

  function turnEquals(a, b) {
    if (!a || !b || a.role !== b.role) return false;
    if (a.stableId && b.stableId) return a.stableId === b.stableId;
    return a.text === b.text;
  }

  // 有序重叠合并：既保留真实重复提问（如多次输入“继续”），也兼容虚拟列表节点复用
  function mergeTurnSnapshots(accumulated, snapshot) {
    if (!snapshot || snapshot.length === 0) return accumulated;
    if (accumulated.length === 0) return snapshot.slice();

    // 较早的记录可能在开始向下滚动后才插入顶部，不能把整份新快照再追加一遍。
    if (snapshot.length > accumulated.length) {
      const offset = snapshot.length - accumulated.length;
      if (accumulated.every((turn, i) => turnEquals(turn, snapshot[offset + i]))) {
        return snapshot.slice();
      }
    }

    const maxOverlap = Math.min(accumulated.length, snapshot.length);
    for (let overlap = maxOverlap; overlap >= 1; overlap--) {
      let matched = true;
      for (let k = 0; k < overlap; k++) {
        if (!turnEquals(accumulated[accumulated.length - overlap + k], snapshot[k])) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return accumulated.concat(snapshot.slice(overlap));
      }
    }

    // 如果整个快照已经包含在 accumulated 末尾窗口内（滚动未越过新消息），则不重复追加
    if (snapshot.length <= accumulated.length) {
      const tailStart = Math.max(0, accumulated.length - snapshot.length - 4);
      for (let start = accumulated.length - snapshot.length; start >= tailStart; start--) {
        let allMatch = true;
        for (let k = 0; k < snapshot.length; k++) {
          if (!turnEquals(accumulated[start + k], snapshot[k])) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) return accumulated;
      }
    }

    return accumulated.concat(snapshot);
  }

  function findScrollContainer(sampleEl) {
    let cur = sampleEl ? sampleEl.parentElement : getMainContainer();
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      const scrollable =
        (style.overflowY === "auto" ||
          style.overflowY === "scroll" ||
          style.overflowY === "overlay") &&
        cur.scrollHeight > cur.clientHeight + 20;
      if (scrollable) return cur;
      cur = cur.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  async function scrollAndCollectTurns(root, images) {
    const parse = el => parseTurnElement(el, images);
    let turnEls = findConversationTurnElements(root);
    if (turnEls.length === 0) return [];

    const scroller = findScrollContainer(turnEls[0]);
    const origScrollTop = scroller.scrollTop;
    const clientH = scroller.clientHeight || 600;
    const hasVerticalOverflow = scroller.scrollHeight > clientH + 80 || origScrollTop > 10;

    // 阶段 1：仅当存在溢出或不在顶部时才向上滚到顶触发早期历史懒加载（短对话跳过无谓等待）
    if (hasVerticalOverflow) {
      let stableRounds = 0;
      for (let i = 0; i < 20 && !state.abortRequested; i++) {
        const prevHeight = scroller.scrollHeight;
        const prevCount = findConversationTurnElements(root).length;
        const prevFirst = findConversationTurnElements(root)[0];
        const prevFirstText = prevFirst ? parseTurnElement(prevFirst).text : "";

        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll"));
        await sleep(380);

        const curHeight = scroller.scrollHeight;
        const curEls = findConversationTurnElements(root);
        const curFirstText = curEls[0] ? parseTurnElement(curEls[0]).text : "";

        if (
          curHeight === prevHeight &&
          curEls.length === prevCount &&
          curFirstText === prevFirstText
        ) {
          stableRounds++;
          if (stableRounds >= 2) break;
        } else {
          stableRounds = 0;
        }
      }
    }

    // 展开被折叠的用户长提问（仅点击 user-query 内明确 aria-expanded="false" 的展开按钮）
    const expandBtns = Array.from(
      root.querySelectorAll('user-query button[aria-expanded="false"], [data-test-id="user-query"] button[aria-expanded="false"]')
    ).filter((b) => isElementVisible(b));
    if (expandBtns.length > 0) {
      for (const b of expandBtns) {
        try {
          b.click();
        } catch (_) {}
      }
      await sleep(250);
    }

    // 记录顶部首条状态（同时校验节点连接与正文一致，避免虚拟列表节点复用误判）
    const topEls = findConversationTurnElements(root);
    const firstElAtTop = topEls[0] || null;
    const firstParsedAtTop = firstElAtTop ? parse(firstElAtTop) : null;

    let merged = topEls.map(parse).filter((t) => t.text);

    // 阶段 2：按视口步长从顶到底扫描合并
    const step = Math.max(260, Math.floor(clientH * 0.75));
    if (scroller.scrollHeight > clientH + 80) {
      let pos = 0;
      let bottomStable = 0;
      for (let s = 0; s < 250 && !state.abortRequested; s++) {
        const maxTop = Math.max(0, scroller.scrollHeight - (scroller.clientHeight || clientH));
        const targetPos = Math.min(pos, maxTop);
        scroller.scrollTop = targetPos;
        await sleep(140);

        const snap = findConversationTurnElements(root)
          .map(parse)
          .filter((t) => t.text);
        merged = mergeTurnSnapshots(merged, snap);

        const newMaxTop = Math.max(0, scroller.scrollHeight - (scroller.clientHeight || clientH));
        if (targetPos >= newMaxTop - 2) {
          bottomStable++;
          if (bottomStable >= 2) break;
        } else {
          bottomStable = 0;
        }
        pos = targetPos + step;
      }
    }

    // 仅当顶部原节点仍在 DOM 且内容未因虚拟列表复用而改变、且 DOM 全量不少于合并量时才直取 DOM
    let finalTurns = merged;
    if (firstElAtTop && document.contains(firstElAtTop) && firstParsedAtTop) {
      const currentFirst = parse(firstElAtTop);
      const fullDomTurns = findConversationTurnElements(root)
        .map(parse)
        .filter((t) => t.text);
      if (
        turnEquals(currentFirst, firstParsedAtTop) &&
        fullDomTurns.length >= merged.length
      ) {
        finalTurns = fullDomTurns;
      }
    }

    scroller.scrollTop = origScrollTop;
    return finalTurns;
  }

  function isComposerElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (
      el.closest(
        'rich-textarea, form, .input-area, .text-input-field, [class*="prompt-input"], [class*="chat-input"], [class*="composer"]'
      )
    ) {
      return true;
    }
    const aria = (el.getAttribute("aria-label") || "").toLowerCase();
    if (/输入|提问|prompt|ask|message|chat/.test(aria) && el.getAttribute("contenteditable") === "true") {
      return true;
    }
    return false;
  }

  function findVerifiedNoteDetailContainer(root = document) {
    const selectors = [
      NOTE_EDITOR_SELECTOR,
      NOTE_BODY_SELECTOR,
      '[class*="artifact-viewer"]',
      "article",
      '[role="article"]'
    ];
    for (const sel of selectors) {
      const candidates = Array.from(root.querySelectorAll(sel)).filter(
        (el) =>
          isElementVisible(el) &&
          !el.closest(`#${PANEL_ID}, #${MODAL_ID}, nav, [role="navigation"], bard-sidenav, user-query, model-response, chat-message`) &&
          !isComposerElement(el) && !el.querySelector("user-query, model-response, chat-message")
      );
      if (candidates.length > 0) {
        return candidates[0];
      }
    }
    return null;
  }

  async function extractCurrentConversationPayload(options = {}) {
    const { scopeRoot = null, preferNoteDetail = false, notebook, item } = options;
    const route = parseRoute();
    const extractRoot = scopeRoot || getMainContainer();
    const images = createImageCollector();

    let noteRoot = preferNoteDetail ? scopeRoot || findVerifiedNoteDetailContainer() : null;
    if (!noteRoot && (route.subItemId || route.hasItemParam)) {
      noteRoot = findVerifiedNoteDetailContainer(extractRoot);
    }
    const turns = noteRoot ? [] : await scrollAndCollectTurns(extractRoot, images);
    if (!noteRoot && !turns.length) noteRoot = findVerifiedNoteDetailContainer(extractRoot);
    let bodyMd = "";
    if (noteRoot) {
      const body = Array.from(noteRoot.querySelectorAll(EDITOR_TEXT_SELECTOR)).find(isElementVisible);
      bodyMd = normalizeMarkdown(domToMarkdown(body || noteRoot, 0, images));
    } else {
      bodyMd = turns.map(t => {
        const heading = t.role === "user" ? "### 👤 用户" : "### ✨ Gemini";
        return `${heading}\n\n${t.text}`;
      }).join("\n\n---\n\n");
    }

    if (location.href !== route.href || (noteRoot && !noteRoot.isConnected)) {
      throw new Error("提取期间页面已切换，请在目标条目重新同步。");
    }
    const clicked = !notebook && selectedNoteEntry(route, noteRoot);
    const membership = notebook || resolveCurrentNotebookMembership(route);
    const title = getConversationTitle({
      route, membership, turns, noteRoot, bodyMd, images, itemTitle: item?.title || clicked?.itemTitle
    });
    const folderPath = buildTargetFolderPath(membership);
    const nbName = membership.inNotebook ? membership.notebookTitle : "";
    const noteId = noteRoot?.getAttribute("data-note-id") ||
      noteRoot?.querySelector("[data-note-id]")?.getAttribute("data-note-id");
    const localId = route.itemParamId || route.subItemId || noteId || item?.stableId || clicked?.stableId;
    let sourceId = "";
    if (route.chatId && !noteRoot) sourceId = "chat:" + route.chatId;
    else if (localId) sourceId = `item:${membership.notebookId || route.host}:${localId}`;
    else if (route.notebookId && !noteRoot && !item?.key) sourceId = "main:" + route.notebookId;

    const metaLines = [
      `- 同步时间：${formatNow()}`,
      nbName ? `- 所属笔记本：${nbName}` : "- 分类：独立对话（未归入笔记本）",
      `- 保存目录：${formatDisplayTargetPath(folderPath)}`,
      `- 来源链接：${location.href}`,
      `- 导出版本：${SYNC_VERSION}`,
      turns.length > 0 ? `- 消息条数：${turns.length}（用户 ${turns.filter(t => t.role === "user").length}，Gemini ${turns.filter(t => t.role === "assistant").length}）` : null
    ].filter(Boolean);

    return {
      title,
      images,
      sourceId,
      fileName: sanitizeFileName(title),
      folderPath,
      membership,
      turnCount: turns.length,
      bodyMd,
      content: `# ${title}\n\n${metaLines.join("\n")}\n\n---\n\n${bodyMd}\n`
    };
  }

  // ===================== 笔记本条目列表发现与整本同步 =====================
  const IGNORE_ITEM_TEXT_RE =
    /^(新建|新建对话|新对话|添加|添加来源|添加笔记|上传|创建|分享|共享|设置|删除|重命名|更多|展开|收起|搜索|登录|退出|导出|同步|返回|关闭|取消|确认|音频概览|工作室|new chat|add source|add note|create|share|settings|delete|rename|more|search|sign in|export|back|close|cancel|studio|audio overview|notebook guide)$/i;

  const EXCLUDE_ANCESTOR_SELECTOR =
    'nav, header, footer, [role="navigation"], [role="banner"], [role="menu"], [role="dialog"], bard-sidenav, side-navigation-content, #nb-sync-drive-panel, #nb-sync-settings-modal, user-query, model-response, chat-message';

  function extractItemTitle(el) {
    const titleEl = el.querySelector(
      '.conversation-title, .note-title, [data-test-id="conversation-title"], [data-test-id="note-title"], .mdc-list-item__primary-text'
    ) || el.querySelector('h1, h2, h3, h4, [class*="title"]:not([class*="subtitle"]), [data-test-id*="title"]');
    const text = getCleanTextWithoutIcons(titleEl || el);
    const tooltip = (titleEl?.getAttribute("title") || el.getAttribute("title") || "").trim();
    if (!text || (/(?:…|\.\.\.)$/.test(text) && tooltip.startsWith(text.replace(/(?:…|\.\.\.)$/, "")))) {
      return tooltip || text;
    }
    return text;
  }

  function dedupeKeepInnermost(elements) {
    const arr = Array.from(elements);
    return arr.filter((el) => !arr.some((other) => other !== el && el.contains(other)));
  }

  function isListWrapperContainer(el) {
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "list" || role === "grid" || role === "listbox") return true;
    const sig = `${el.tagName} ${typeof el.className === "string" ? el.className : ""} ${
      el.getAttribute("data-test-id") || ""
    }`.toLowerCase();
    return /\b(conversation-list|chat-list|notebook-list|note-list|artifact-list|items-list)\b/.test(
      sig
    );
  }

  function findSafeClickTarget(itemEl, expectedHref = null) {
    if (itemEl.tagName === "A") return itemEl;
    if (expectedHref) {
      const anchors = Array.from(itemEl.querySelectorAll("a[href]"));
      for (const a of anchors) {
        try {
          const u = new URL(a.getAttribute("href"), location.origin);
          if (u.href === expectedHref) return a;
        } catch (_) {}
      }
    }
    const titleEl = itemEl.querySelector(
      'h1, h2, h3, h4, [class*="title"], [data-test-id*="title"], .mdc-list-item__primary-text'
    );
    if (
      titleEl &&
      !titleEl.closest('button[aria-haspopup], [aria-label*="更多"], [aria-label*="More" i]')
    ) {
      return titleEl;
    }
    return itemEl;
  }

  const EPHEMERAL_DOM_ID_RE = /^(?:mat-|mdc-|cdk-|ng-|ember|react-|yui_)/i;

  function getStableItemId(el) {
    const explicit =
      el.getAttribute("data-item-id") ||
      el.getAttribute("data-note-id") ||
      el.getAttribute("data-conversation-id") ||
      el.getAttribute("data-id");
    if (explicit) return explicit;
    // 忽略 Angular/Material 自动生成的临时自增 DOM ID（返回列表后会重新编号，导致后续条目无法定位）
    if (el.id && !EPHEMERAL_DOM_ID_RE.test(el.id)) return el.id;
    return null;
  }

  function isSameOriginItemLink(url, curRoute) {
    if (url.origin !== location.origin) return false;
    if (url.href === location.href) return false;

    const parsedTarget = parseRoute(url.href);
    if (parsedTarget.notebookId && parsedTarget.notebookId !== curRoute.notebookId) return false;
    return Boolean(parsedTarget.chatId || (parsedTarget.notebookId &&
      (parsedTarget.subItemId || parsedTarget.hasItemParam)));
  }

  function findNotebookItems() {
    const main = getMainContainer();
    const curRoute = parseRoute();
    const items = [];
    const seenKeys = new Set();
    const coveredElements = [];
    const titleOccCount = new Map();

    const tryPush = (el, href) => {
      if (!isElementVisible(el)) return;
      if (el.closest(EXCLUDE_ANCESTOR_SELECTOR)) return;
      if (isListWrapperContainer(el)) return;

      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 20) return;

      const title = extractItemTitle(el);
      if (!title || IGNORE_ITEM_TEXT_RE.test(title)) return;

      let key;
      const stableId = getStableItemId(el);
      const occ = (titleOccCount.get(title) || 0) + 1;
      titleOccCount.set(title, occ);
      if (href) {
        key = `href::${href}`;
      } else if (stableId) {
        key = `id::${stableId}`;
      } else {
        key = `card::${title}::#${occ}`;
      }

      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      coveredElements.push(el);
      items.push({ key, title, titleOcc: occ, href: href || null, stableId, el });
    };

    // 1. 收集同源条目链接（支持 /app/、/gem/.../、/chat/、以及 /notebook/<id>/ 子路径/参数/哈希）
    const anchors = Array.from(main.querySelectorAll("a[href]"));
    for (const a of anchors) {
      let url;
      try {
        url = new URL(a.getAttribute("href"), location.href);
      } catch (_) {
        continue;
      }
      if (isSameOriginItemLink(url, curRoute)) {
        tryPush(a, url.href);
      }
    }

    // 2. 同时扫描可点击条目卡片（不因发现 1 个链接就提前跳过卡片扫描）
    const cardSelectors = [
      '[data-test-id="conversation-item"]',
      '[data-test-id="conversation"]',
      '[data-test-id*="chat-item"]',
      '[data-test-id*="notebook-item"]',
      '[data-test-id*="note-card"]',
      '[data-test-id*="artifact-card"]',
      '[data-test-id*="artifact-item"]',
      "mat-list-item",
      "mat-card",
      '[role="listitem"]',
      '[class*="conversation-item"]',
      '[class*="notebook-chat"]',
      '[class*="thread-item"]',
      '[class*="project-item"]',
      '[class*="chat-card"]',
      '[class*="notebook-item"]',
      '[class*="note-card"]',
      '[class*="artifact-item"]'
    ].join(", ");

    const rawCards = Array.from(main.querySelectorAll(cardSelectors)).filter(
      (el) => isElementVisible(el) && !isListWrapperContainer(el)
    );
    // 保留最内层叶子卡片，避免外层列表容器吞掉内部多张卡片
    const cards = dedupeKeepInnermost(rawCards);

    for (const card of cards) {
      // 已经由内部链接收录过的卡片不重复计入
      if (coveredElements.some((cov) => cov === card || card.contains(cov) || cov.contains(card))) {
        continue;
      }
      // 仅当卡片内部所有链接都是外部链接且没有其它可交互结构时才跳过纯外链来源
      const cardAnchors = Array.from(card.querySelectorAll("a[href]"));
      if (cardAnchors.length > 0) {
        const hasSameOrigin = cardAnchors.some((a) => {
          try {
            return new URL(a.getAttribute("href"), location.origin).origin === location.origin;
          } catch (_) {
            return false;
          }
        });
        if (!hasSameOrigin) continue;
      }
      tryPush(card, null);
    }

    return sortByDocumentOrder(items.map((x) => x.el)).map((el) =>
      items.find((x) => x.el === el)
    );
  }

  async function collectAllNotebookItems() {
    const firstVisible = findNotebookItems();
    const sampleEl = firstVisible[0] ? firstVisible[0].el : getMainContainer().firstElementChild;
    const scroller = findScrollContainer(sampleEl);
    const origScrollTop = scroller.scrollTop;

    const orderedKeys = [];
    const descriptorMap = new Map();

    const recordCurrent = () => {
      const visible = findNotebookItems();
      let added = 0;
      for (const it of visible) {
        if (!descriptorMap.has(it.key)) {
          orderedKeys.push(it.key);
          descriptorMap.set(it.key, {
            key: it.key,
            title: it.title,
            titleOcc: it.titleOcc || 1,
            href: it.href,
            stableId: it.stableId,
            scrollTopHint: scroller.scrollTop
          });
          added++;
        }
      }
      return added;
    };

    scroller.scrollTop = 0;
    await sleep(200);
    recordCurrent();

    const clientH = scroller.clientHeight || 600;
    const step = Math.max(240, Math.floor(clientH * 0.75));
    if (scroller.scrollHeight > clientH + 40) {
      let pos = 0;
      let bottomStable = 0;
      for (let i = 0; i < 120 && !state.abortRequested; i++) {
        const maxTop = Math.max(0, scroller.scrollHeight - (scroller.clientHeight || clientH));
        const targetPos = Math.min(pos, maxTop);
        scroller.scrollTop = targetPos;
        await sleep(250);
        const added = recordCurrent();

        const newMaxTop = Math.max(0, scroller.scrollHeight - (scroller.clientHeight || clientH));
        if (targetPos >= newMaxTop - 2 && added === 0) {
          bottomStable++;
          if (bottomStable >= 2) break;
        } else {
          bottomStable = 0;
        }
        pos = targetPos + step;
      }
    }

    scroller.scrollTop = origScrollTop;
    await sleep(150);

    return orderedKeys.map((k, idx) => ({ ...descriptorMap.get(k), index: idx }));
  }

  async function locateItemOnNotebookPage(target) {
    const matchFrom = (list) => {
      const exact =
        list.find((x) => x.key === target.key) ||
        (target.href ? list.find((x) => x.href === target.href) : null) ||
        (target.stableId ? list.find((x) => x.stableId === target.stableId) : null);
      if (exact) return exact;
      // 回退：列表重挂载后若无 href/stableId，按标题及同名序号重新匹配
      if (target.title && !target.href && !target.stableId) {
        const sameTitle = list.filter((x) => x.title === target.title);
        if (sameTitle.length > 0) {
          return sameTitle[(target.titleOcc || 1) - 1] || null;
        }
      }
      return null;
    };

    let found = matchFrom(findNotebookItems());
    if (found) return found;

    // 虚拟列表：滚动到记录的 scrollTopHint，未命中再从顶到底扫一遍定位
    const visible = findNotebookItems();
    const scroller = findScrollContainer(visible[0] ? visible[0].el : getMainContainer().firstElementChild);

    if (typeof target.scrollTopHint === "number") {
      scroller.scrollTop = target.scrollTopHint;
      await sleep(250);
      found = matchFrom(findNotebookItems());
      if (found) return found;
    }

    const clientH = scroller.clientHeight || 600;
    const step = Math.max(240, Math.floor(clientH * 0.75));
    let pos = 0;
    for (let i = 0; i < 120 && !state.abortRequested; i++) {
      const maxTop = Math.max(0, scroller.scrollHeight - (scroller.clientHeight || clientH));
      const targetPos = Math.min(pos, maxTop);
      scroller.scrollTop = targetPos;
      await sleep(200);
      found = matchFrom(findNotebookItems());
      if (found) return found;
      if (targetPos >= maxTop - 2) break;
      pos = targetPos + step;
    }
    return null;
  }

  function findOpenDetailOverlay() {
    // 不能根据弹窗尺寸或字数推测它是笔记，普通设置/分享弹窗也可能很大。
    const overlays = document.querySelectorAll('[role="dialog"], .cdk-overlay-pane');
    for (const el of overlays) {
      if (isElementVisible(el) && findVerifiedNoteDetailContainer(el)) return el;
    }
    return Array.from(document.querySelectorAll(NOTE_EDITOR_SELECTOR)).find(
      el => isElementVisible(el) && !isComposerElement(el) &&
        !el.closest("user-query, model-response, chat-message, [role='navigation'], nav")
    ) || null;
  }

  function isOnExactNotebookOverview(notebookId) {
    const r = parseRoute();
    return Boolean(notebookId && r.notebookId === notebookId && !r.subItemId && !r.hasItemParam);
  }

  function readItemView() {
    const overlay = findOpenDetailOverlay();
    const main = getMainContainer();
    const turn = !overlay && findConversationTurnElements(main)[0];
    const note = overlay || findVerifiedNoteDetailContainer(main);
    const signature = el => {
      const text = (el?.innerText || "").trim();
      return `${text.length}:${text.slice(0, 80)}:${text.slice(-80)}`;
    };
    return { overlay, note, turn, noteSig: signature(note), chatSig: signature(turn) };
  }

  async function waitForItemLoaded({ beforeUrl, before, expectedHref }) {
    const deadline = Date.now() + 12000;
    const expected = expectedHref && parseRoute(expectedHref);
    let lastSig = "";
    let stableCount = 0;

    while (Date.now() < deadline && !state.abortRequested) {
      await sleep(300);
      const urlChanged = location.href !== beforeUrl;
      const view = readItemView();
      const newNote = view.note && (view.note !== before.note || view.noteSig !== before.noteSig);
      const newChat = view.turn && (view.turn !== before.turn || view.chatSig !== before.chatSig);
      const matches = !expected || sameItemRoute(parseRoute(), expected) ||
        (!urlChanged && view.overlay && newNote);
      // SPA 可能先切路由再替换正文。列表、按钮或地址变化本身都不代表已切到目标条目。
      if (!matches || (!newChat && !newNote)) {
        stableCount = 0;
        continue;
      }
      const detailRoot = newNote && (!newChat || view.overlay) ? view.note : null;
      const sig = location.href + (detailRoot ? view.noteSig : getMainContainer().innerText);
      stableCount = sig === lastSig ? stableCount + 1 : 0;
      lastSig = sig;
      if (stableCount >= 2) {
        return { ok: true, detailRoot };
      }
    }

    return { ok: false, detailRoot: findOpenDetailOverlay() };
  }

  function findExactNotebookLink(notebookId, { allowSidebar = true, allowHidden = false } = {}) {
    const anchors = Array.from(document.querySelectorAll('a[href*="/notebook/"]'));
    const matching = [];
    for (const a of anchors) {
      if (a.closest(`#${PANEL_ID}, #${MODAL_ID}`)) continue;
      if (!allowHidden && !isElementVisible(a)) continue;
      try {
        const r = parseRoute(a.getAttribute("href"));
        if (r.notebookId !== notebookId || r.subItemId || r.hasItemParam) continue;
      } catch (_) {
        continue;
      }
      const inSidebar = Boolean(a.closest('bard-sidenav, nav, [role="navigation"], [class*="sidenav"]'));
      if (inSidebar && !allowSidebar) continue;
      matching.push({ el: a, inSidebar });
    }
    // 优先非侧边栏的精确返回链接，其次侧边栏中对应 notebookId 的链接（Angular SPA 原生跳转）
    const nonSidebar = matching.find((m) => !m.inSidebar);
    if (nonSidebar) return nonSidebar.el;
    return matching.length > 0 ? matching[0].el : null;
  }

  function findBackOrCloseButton(root = document) {
    const buttons = Array.from(root.querySelectorAll('button, [role="button"]'));
    for (const b of buttons) {
      if (!isElementVisible(b)) continue;
      if (b.closest(`#${PANEL_ID}, #${MODAL_ID}`)) continue;
      if (b.closest('bard-sidenav, nav, [role="navigation"]')) continue;

      const aria = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""}`.trim();
      if (/菜单|侧边栏|导航|menu|sidenav|sidebar|navigation|drawer/i.test(aria)) continue;
      if (/返回|关闭|back|close/i.test(aria)) return b;

      const iconEl = b.querySelector("mat-icon, .google-symbols, .material-icons");
      const iconText = (iconEl ? iconEl.textContent : "").trim().toLowerCase();
      if (
        iconText === "arrow_back" ||
        iconText === "arrow_back_ios" ||
        iconText === "chevron_left" ||
        iconText === "close"
      ) {
        return b;
      }
    }
    return null;
  }

  async function returnToNotebookPage(notebookUrl, notebookId, openedDetailEl, attemptIndex = 0) {
    const startHref = location.href;
    const waitReturn = async (maxMs) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline && !state.abortRequested) {
        await sleep(250);
        const backOnOverview = isOnExactNotebookOverview(notebookId);
        const detailClosed = !openedDetailEl || !isElementVisible(openedDetailEl);
        if (backOnOverview && detailClosed && findNotebookItems().length > 0) {
          await sleep(250);
          return true;
        }
      }
      return false;
    };

    if (location.href !== notebookUrl) {
      // 策略 1：优先点击页面内精确指向当前 notebookId 的链接（先正文/顶栏，再左侧栏，重试时兼容已折叠的侧边栏）
      const exactLink = findExactNotebookLink(notebookId, {
        allowSidebar: true,
        allowHidden: attemptIndex > 0
      });
      if (exactLink) {
        console.log("[NB-Sync] 返回列表：点击精确笔记本链接", exactLink.getAttribute("href"));
        exactLink.click();
        if (await waitReturn(5000)) return true;
      }

      // 策略 2：尝试页面内返回按钮（含 arrow_back 图标）
      if (!isOnExactNotebookOverview(notebookId)) {
        const backBtn = findBackOrCloseButton(document);
        if (backBtn) {
          console.log("[NB-Sync] 返回列表：点击返回按钮", backBtn.getAttribute("aria-label") || backBtn.textContent);
          backBtn.click();
          if (await waitReturn(4000)) return true;
        }
      }

      // 策略 3：调用 history.back()（若中间落到 /app 等过渡页，再退一步）
      if (!isOnExactNotebookOverview(notebookId)) {
        console.log("[NB-Sync] 返回列表：执行 history.back()，当前 URL =", location.href);
        history.back();
        if (await waitReturn(3500)) return true;

        if (!isOnExactNotebookOverview(notebookId) && location.href !== startHref) {
          console.log("[NB-Sync] 返回落到过渡页，再次 history.back()，当前 URL =", location.href);
          history.back();
          if (await waitReturn(3500)) return true;
        }
      }
    } else {
      // 同 URL 弹窗/抽屉场景：先在详情容器内找关闭/返回按钮，再全页找，最后发 Escape
      const closeBtn =
        (openedDetailEl && openedDetailEl.isConnected && findBackOrCloseButton(openedDetailEl)) ||
        findBackOrCloseButton(document);
      if (closeBtn) {
        console.log("[NB-Sync] 同 URL 返回：点击关闭/返回按钮");
        closeBtn.click();
      } else {
        console.log("[NB-Sync] 同 URL 返回：触发 Escape");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
      if (await waitReturn(5000)) return true;
    }

    console.warn("[NB-Sync] 返回列表未成功，当前 URL =", location.href, "目标 =", notebookUrl);
    return false;
  }

  // GAS 按文件名覆盖。单条和整本共用同一份目录索引，只有成功写入后才记录归属。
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
    if (!cfg.gasWebhookUrl) {
      openSettingsModal();
      return null;
    }
    return cfg;
  }

  function postToGas(payloadObj, timeoutMs = 35000) {
    return new Promise((resolve, reject) => {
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
            console.error(`[NB-Sync] 返回异常 (${elapsed}ms, status=${res.status})：`, res.responseText);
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
        onerror: (err) => {
          console.error("[NB-Sync] 网络错误：", err);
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
      imageCount: 0, failures: [], oldServer: false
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
    const hint = session.oldServer ? "请将 Code.gs 更新到 2.8 并重新部署，再次保存。" :
      "未保存的位置已标注。可在图片加载完成后再次保存。";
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
      }
      GM_setValue(storeKey, Array.from(owners));
    }

    return uploadedNames;
  }

  // ===================== 执行动作 =====================
  async function handleSyncCurrentChat(ui) {
    if (state.isSyncing) return;
    if (!ensureConfigured()) return;

    state.isSyncing = true;
    state.abortRequested = false;
    setSyncingUI(ui, "正在提取正文...");

    try {
      const openOverlay = findOpenDetailOverlay();
      const payload = await extractCurrentConversationPayload(
        openOverlay ? { scopeRoot: openOverlay, preferNoteDetail: true } : {}
      );
      if (!payload.bodyMd) {
        throw new Error("未找到可保存的笔记或对话正文，请等待加载完成，或点击“诊断”检查页面。");
      }

      const session = createDriveSession(payload.folderPath, ui);
      const item = await prepareDriveItem(session, payload);
      setSyncingUI(ui, `上传中 (${payload.turnCount || 1} 段)...`);
      const [name] = await uploadItemsBatchToDrive(session, [item]);
      showDoneStatus(ui, `已保存 ${name}.md${session.imageCount ? " · " + session.imageCount + " 张图片" : ""} ✓`);
      reportImageResults(session);
    } catch (err) {
      showErrorStatus(ui, err.message);
    } finally {
      state.isSyncing = false;
      setTimeout(() => refreshPanel(), 2500);
    }
  }

  async function handleSyncWholeNotebook(ui) {
    if (state.isSyncing) return;
    const cfg = ensureConfigured();
    if (!cfg) return;

    state.isSyncing = true;
    state.abortRequested = false;

    const route = parseRoute();
    const notebookId = route.notebookId || "unknown";
    const notebookUrl = location.href;
    const notebookTitle = getNotebookTitle(notebookId);
    const notebookFolderPath = ["Notebook", sanitizeFileName(notebookTitle)];

    indexCurrentNotebookItems(notebookId, notebookTitle);
    setSyncingUI(ui, "正在扫描笔记本条目...", true);

    try {
      const notebook = { inNotebook: true, notebookId, notebookTitle };
      const session = createDriveSession(notebookFolderPath, ui, true);
      const pendingUploads = [];
      const failed = [];
      const skipped = [];

      // 1. 若笔记本页同屏自带主对话（如 NotebookLM），单独保存为“笔记本主对话.md”
      const inlineTurns = findConversationTurnElements();
      if (inlineTurns.length > 0) {
        setSyncingUI(ui, "正在提取笔记本主对话...", true);
        const mainChat = await extractCurrentConversationPayload({ notebook });
        if (mainChat.bodyMd) pendingUploads.push(await prepareDriveItem(session, mainChat));
      }

      // 2. 分步滚动并累计所有条目（兼容虚拟列表）
      const initialItems = await collectAllNotebookItems();
      indexCurrentNotebookItems(notebookId, notebookTitle);
      console.log("[NB-Sync] 开始整本同步：", {
        notebookTitle,
        notebookFolderPath,
        discoveredCount: initialItems.length,
        items: initialItems.map((it) => ({ title: it.title, href: it.href, stableId: it.stableId }))
      });

      if (initialItems.length === 0 && pendingUploads.length === 0) {
        throw new Error(
          "未识别到可进入的笔记本条目。请点击“诊断”查看页面信息，或先点进单条对话使用“保存当前对话”。"
        );
      }

      // 3. 在离开每条笔记前处理临时图片，队列只保留最终的 Markdown。
      let returnStopReason = "";
      for (let i = 0; i < initialItems.length; i++) {
        if (state.abortRequested) break;
        const target = initialItems[i];
        setSyncingUI(
          ui,
          `抓取 (${i + 1}/${initialItems.length})：${target.title.slice(0, 12)}...`,
          true
        );

        const matched = await locateItemOnNotebookPage(target);
        if (!matched) {
          console.warn("[NB-Sync] 列表中未定位到条目：", target.title);
          skipped.push({ title: target.title, reason: "返回后未能定位该条目" });
          continue;
        }

        const beforeUrl = location.href;
        const before = readItemView();
        const clickTarget = findSafeClickTarget(matched.el, target.href);

        const prevTargetAttr = clickTarget.getAttribute && clickTarget.getAttribute("target");
        try {
          if (prevTargetAttr === "_blank") {
            clickTarget.removeAttribute("target");
          }
          clickTarget.click();
        } finally {
          if (prevTargetAttr === "_blank" && clickTarget.isConnected) {
            clickTarget.setAttribute("target", "_blank");
          }
        }

        const loadRes = await waitForItemLoaded({
          beforeUrl,
          before,
          expectedHref: target.href
        });
        if (state.abortRequested) break;

        if (!loadRes.ok) {
          console.warn("[NB-Sync] 条目加载超时，跳过上传：", target.title);
          failed.push({ title: target.title, reason: "页面加载超时" });
        } else {
          const itemRoute = parseRoute();
          if (itemRoute.chatId) {
            saveChatNotebookEntries([
              { chatId: itemRoute.chatId, notebookId, notebookTitle, itemTitle: target.title }
            ]);
          }
          const itemPayload = await extractCurrentConversationPayload({
            notebook,
            item: target,
            scopeRoot: loadRes.detailRoot || null,
            preferNoteDetail: Boolean(loadRes.detailRoot)
          });

          if (!itemPayload.bodyMd) {
            console.warn("[NB-Sync] 条目未提取到正文，跳过上传：", target.title);
            failed.push({ title: target.title, reason: "未提取到有效正文" });
          } else {
            pendingUploads.push(await prepareDriveItem(session, itemPayload));
          }
        }

        // 返回笔记本列表，多策略重试；若仍失败则先上传已抓到的条目，再明确告知中断位置
        if (i < initialItems.length - 1 || loadRes.detailRoot || !isOnExactNotebookOverview(notebookId)) {
          let returned = await returnToNotebookPage(notebookUrl, notebookId, loadRes.detailRoot, 0);
          if (!returned && !state.abortRequested) {
            await sleep(400);
            returned = await returnToNotebookPage(notebookUrl, notebookId, loadRes.detailRoot, 1);
          }
          if (!returned && !state.abortRequested) {
            const remaining = initialItems.length - 1 - i;
            returnStopReason = `在第 ${i + 1} 条「${target.title}」后未能返回笔记本列表，剩余 ${remaining} 条未抓取`;
            break;
          }
        }
      }

      if (state.abortRequested) {
        showDoneStatus(ui, "已中止，未上传正文，已写入的图片会保留");
        return;
      }

      if (pendingUploads.length === 0) {
        throw new Error(
          returnStopReason ||
            `未成功抓取任何条目（失败 ${failed.length} 条，跳过 ${skipped.length} 条），请点“诊断”查看详情。`
        );
      }

      // 4. 批量高速上传（同目录每批最多 8 个独立文件共用 1 次 GAS 请求，大幅提速）
      const succeeded = await uploadItemsBatchToDrive(
        session,
        pendingUploads,
        (done, total) => {
          setSyncingUI(ui, `高速上传中 (${done}/${total})...`, true);
        }
      );

      if (state.abortRequested && succeeded.length < pendingUploads.length) {
        showDoneStatus(ui, `已中止，已保存 ${succeeded.length} 条正文`);
        return;
      }
      reportImageResults(session);
      if (returnStopReason) {
        throw new Error(`${returnStopReason}（已成功保存前 ${succeeded.length} 条）`);
      }

      if (failed.length > 0 || skipped.length > 0) {
        console.warn("[NB-Sync] 部分条目未同步：", { succeeded, failed, skipped });
        showDoneStatus(
          ui,
          `完成：成功 ${succeeded.length}，失败 ${failed.length}，跳过 ${skipped.length}`
        );
        alert(
          `整本同步部分完成：\n` +
            `成功：${succeeded.length} 条\n` +
            `失败：${failed.length} 条\n` +
            `跳过：${skipped.length} 条\n\n` +
            (failed.length
              ? `失败条目：\n- ${failed.map((f) => `${f.title}（${f.reason}）`).join("\n- ")}\n`
              : "") +
            (skipped.length
              ? `跳过条目：\n- ${skipped.map((s) => `${s.title}（${s.reason}）`).join("\n- ")}\n`
              : "")
        );
      } else {
        showDoneStatus(ui, `已保存 ${succeeded.length} 条${session.imageCount ? " · " + session.imageCount + " 张图片" : ""} ✓`);
      }
    } catch (err) {
      showErrorStatus(ui, err.message);
    } finally {
      state.isSyncing = false;
      setTimeout(() => refreshPanel(), 3000);
    }
  }

  async function handleDiagnose() {
    const cfg = getConfig();
    const route = parseRoute();
    const turns = findConversationTurnElements();
    const items = findNotebookItems();
    const membership = resolveCurrentNotebookMembership(route);
    const targetFolderPath = buildTargetFolderPath(membership);
    const indexedCount = Object.keys(getChatNotebookMap()).length;

    let gasVersion = "未配置 Webhook 或 Token";
    if (cfg.gasWebhookUrl && cfg.secretToken) {
      try {
        const result = await postToGas({ action: "version" }, 15000);
        gasVersion = result.gasVersion ? `v${result.gasVersion}` : "旧部署未返回版本号";
      } catch (err) {
        gasVersion = /Unknown action|Empty content/i.test(err.message)
          ? "旧部署未返回版本号，请更新 Code.gs 并重新部署"
          : `检测失败（${err.message}）`;
      }
    }
    const users = turns.filter(el => detectTurnRole(el) === "user");
    const report = {
      scriptVersion: SYNC_VERSION,
      gasVersion,
      userTurns: users.length,
      userTexts: users.filter(el => extractUserText(el)).length,
      uploadedImages: users.reduce((n, el) => n + el.querySelectorAll('img[data-test-id="uploaded-img"]').length, 0),
      url: location.href,
      hasWebhookConfigured: Boolean(cfg.gasWebhookUrl),
      hasTokenConfigured: Boolean(cfg.secretToken),
      route,
      membership,
      targetDir: formatDisplayTargetPath(targetFolderPath),
      indexedChatCount: indexedCount,
      detectedTurnsCount: turns.length,
      detectedTurnTags: Array.from(new Set(turns.map((el) => el.tagName.toLowerCase()))),
      sampleTurns: turns.slice(0, 6).map((el) => {
        const p = parseTurnElement(el);
        const rawLen = (el.innerText || "").trim().length;
        const item = {
          tag: el.tagName.toLowerCase(),
          role: p.rawRole,
          rawLen,
          extractedLen: p.text.length,
          textPreview: p.text.slice(0, 80)
        };
        if (rawLen > 0 && p.text.length < rawLen * 0.5) {
          item.htmlSnippet = (el.innerHTML || "").slice(0, 500);
        }
        return item;
      }),
      detectedItemsCount: items.length,
      sampleItems: items.slice(0, 10).map((x) => ({
        title: x.title,
        href: x.href,
        stableId: x.stableId,
        tag: x.el ? x.el.tagName.toLowerCase() : ""
      }))
    };
    console.log("[NB-Sync 诊断报告]", report);
    alert(
      `[NB-Sync 页面诊断]\n油猴 v${SYNC_VERSION} / GAS ${gasVersion}\n` +
        `Webhook / Token: ${report.hasWebhookConfigured ? "已填" : "未填"} / ${
          report.hasTokenConfigured ? "已填" : "未填"
        }\n` +
        `URL: ${location.pathname}\n` +
        `归属判定: ${
          membership.inNotebook
            ? `笔记本「${membership.notebookTitle}」(依据: ${membership.source})`
            : "独立对话（未归入笔记本）"
        }\n` +
        `保存目录: ${report.targetDir}\n` +
        `本地已索引笔记本对话数: ${indexedCount}\n` +
        `识别到对话消息数: ${report.detectedTurnsCount}\n` +
        `用户消息 ${report.userTurns} 条，其中有文字 ${report.userTexts} 条，上传图片 ${report.uploadedImages} 张\n` +
        `识别到笔记本条目数: ${report.detectedItemsCount}\n` +
        (report.sampleItems.length
          ? `前几条标题:\n- ${report.sampleItems.map((i) => i.title).join("\n- ")}\n`
          : "") +
        `\n详细信息已输出到浏览器控制台 (F12 -> Console)。`
    );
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

    btnNotebook.addEventListener("click", () => handleSyncWholeNotebook(ui));
    btnChat.addEventListener("click", () => handleSyncCurrentChat(ui));
    btnAbort.addEventListener("click", () => {
      state.abortRequested = true;
      btnAbort.disabled = true;
      btnAbort.textContent = "中止中...";
    });
    btnSettings.addEventListener("click", openSettingsModal);
    btnDiag.addEventListener("click", handleDiagnose);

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

  function resolvePanelVisibility({
    route,
    turnsCount,
    notebookItemsCount,
    hasOpenDetailOverlay,
    hasNoteDetail,
    allowedNotebook
  }) {
    const isSingleItemRoute = Boolean(route.chatId || route.subItemId || route.hasItemParam);
    const isSingleDetailView = Boolean(
      hasOpenDetailOverlay || (hasNoteDetail && notebookItemsCount === 0)
    );
    // 即使 URL 仍停留在 /notebook/<id>，详情页也只提供单条保存。
    const isSingleConversationView = turnsCount > 0 && notebookItemsCount === 0;
    const isSinglePage = Boolean(isSingleItemRoute || isSingleDetailView || isSingleConversationView);
    const isNotebookOverview = Boolean(route.notebookId && !isSinglePage);

    return {
      isSinglePage,
      isNotebookOverview,
      showNotebookBtn: Boolean(isNotebookOverview && allowedNotebook),
      showChatBtn: isSinglePage || turnsCount > 0
    };
  }

  function refreshPanel() {
    if (state.isSyncing) return;

    const route = parseRoute();
    const existing = document.getElementById(PANEL_ID);

    const turnsCount = findConversationTurnElements().length;
    const overlay = findOpenDetailOverlay();
    const detail = overlay || findVerifiedNoteDetailContainer(getMainContainer());
    const hasOpenDetailOverlay = Boolean(overlay);
    const hasNoteDetail = Boolean(detail);
    selectedNoteEntry(route, detail);
    const notebookItems =
      route.notebookId && !route.subItemId && !route.chatId && !route.hasItemParam && !hasOpenDetailOverlay
        ? findNotebookItems()
        : [];

    const { isNotebookOverview, showNotebookBtn, showChatBtn } = resolvePanelVisibility({
      route,
      turnsCount,
      notebookItemsCount: notebookItems.length,
      hasOpenDetailOverlay,
      hasNoteDetail,
      allowedNotebook: isNotebookAllowedByTargetIds(route.notebookId)
    });

    // 在笔记本总览页时自动扫描并索引其条目 chatId -> 笔记本归属
    if (isNotebookOverview) {
      const nbTitle = getNotebookTitle(route.notebookId);
      indexCurrentNotebookItems(route.notebookId, nbTitle);
    }

    if (!showNotebookBtn && !showChatBtn) {
      if (existing) existing.style.display = "none";
      return;
    }

    const membership = resolveCurrentNotebookMembership(route);
    const targetFolderPath = buildTargetFolderPath(membership);
    const targetDirLabel = formatDisplayTargetPath(targetFolderPath);

    const ui = getOrCreatePanel();
    ui.panel.style.display = "flex";
    ui.btnStatus.style.display = "none";
    ui.btnAbort.style.display = "none";
    ui.btnSettings.style.display = "inline-block";
    ui.btnDiag.style.display = "inline-block";

    ui.btnNotebook.style.display = showNotebookBtn ? "inline-block" : "none";
    if (showNotebookBtn) {
      ui.btnNotebook.title = `将保存到 ${targetDirLabel}`;
    }

    ui.btnChat.style.display = showChatBtn ? "inline-block" : "none";
    if (showChatBtn) {
      const shortBadge = membership.inNotebook
        ? `Notebook/${membership.notebookTitle.slice(0, 10)}`
        : "根目录";
      const isNote = hasOpenDetailOverlay || (hasNoteDetail && (!turnsCount || route.subItemId || route.hasItemParam));
      ui.btnChat.textContent = `${isNote ? "保存当前笔记" : "保存当前对话"} (${shortBadge})`;
      ui.btnChat.title = `将保存到 ${targetDirLabel}`;
    }
  }

  setInterval(refreshPanel, 1000);
})();
