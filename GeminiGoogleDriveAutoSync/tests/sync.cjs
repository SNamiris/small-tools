// 在独立的 Chromium 中点击实际按钮。拦截全部请求，不使用登录状态或真实 Drive。
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright-core");

const script = path.resolve(process.argv[2] || path.join(__dirname, "..", "GeminiGoogleDriveAutoSync.js"));
const gas = path.join(__dirname, "..", "Code.gs");

// 运行仓库里的 doPost，只把 Apps Script 的宿主服务换成内存对象。
function fakeDrive() {
  window.files = {};
  const iterator = value => ({ hasNext: () => Boolean(value), next: () => value });
  function folder(dir) {
    const folders = new Map();
    const children = [];
    return {
      getName: () => dir,
      getFiles() {
        let i = 0;
        return { hasNext: () => i < children.length, next: () => children[i++] };
      },
      getFoldersByName: name => iterator(folders.get(name)),
      createFolder(name) {
        const child = folder(dir ? dir + "/" + name : name);
        folders.set(name, child);
        return child;
      },
      getFilesByName: name => iterator(files[dir + "/" + name]),
      createFile(name, content) {
        if (typeof name === "object") {
          content = name.data;
          name = name.name;
        }
        const key = dir + "/" + name;
        if (files[key]) throw new Error("重名文件 " + key);
        let description;
        const file = files[key] = {
          content, getName: () => name, getId: () => key, getUrl: () => "https://example.invalid/",
          getDescription: () => description, setDescription(value) { description = value; },
          setContent(value) { this.content = value; }
        };
        children.push(file);
        return file;
      }
    };
  }
  window.DriveApp = folder("");
  const digests = new Map();
  window.cacheDigest = async data => {
    const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
    digests.set(data, Array.from(new Int8Array(await crypto.subtle.digest("SHA-256", bytes))));
  };
  const toBase64 = bytes => btoa(String.fromCharCode(...bytes.map(n => n & 255)));
  window.Utilities = {
    base64Decode: data => Array.from(atob(data), ch => (ch.charCodeAt(0) << 24) >> 24),
    DigestAlgorithm: { SHA_256: "SHA-256" },
    computeDigest: (_, bytes) => digests.get(toBase64(bytes)),
    newBlob: (bytes, type, name) => ({ data: toBase64(bytes), type, name })
  };
  window.LockService = { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) };
  window.PropertiesService = { getScriptProperties: () => ({ getProperty: () => "test" }) };
  window.ContentService = {
    MimeType: { JSON: "json" },
    createTextOutput: text => ({ setMimeType: () => text })
  };
}
const chat = (question, answer = "答复") =>
  '<user-query><h2 class="cdk-visually-hidden">你说</h2>' + question +
  '<button>复制</button></user-query><model-response><message-content><p>' +
  answer + '</p></message-content></model-response>';

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const image = (data, alt, extra = "") => `<img width="160" height="100" alt="${alt}" ${extra} src="data:image/${data === gif ? "gif" : "png"};base64,${data}">`;

async function fixture(browser, route, body, run) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const html = '<!doctype html><meta charset="utf-8"><style>' +
      'user-query, model-response, message-content, user-query-content, note-editor, main a {display:block}' +
      'main a {min-height:30px}</style>' + body;
    await page.route("**/*", r => r.fulfill({ contentType: "text/html", body: html }));
    await page.goto("https://gemini.google.com" + route);
    await page.evaluate(fakeDrive);
    await page.addScriptTag({ path: gas });
    await page.evaluate(() => {
      const storage = { gas_webhook_url: "https://example.invalid/exec", secret_token: "test" };
      window.requests = [];
      window.imagePosts = [];
      window.imageGets = [];
      window.imageResponses = {};
      window.alerts = [];
      window.alert = message => alerts.push(message);
      window.GM_getValue = (key, fallback) => storage[key] ?? fallback;
      window.GM_setValue = (key, value) => { storage[key] = value; };
      window.GM_xmlhttpRequest = async request => {
        if (request.method === "GET") {
          imageGets.push(request.url);
          const data = imageResponses[request.url];
          if (!data) return request.onerror();
          return request.onload({ status: 200, response: Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer });
        }
        const payload = JSON.parse(request.data);
        if (payload.action === "images") {
          imagePosts.push(payload);
          if (window.oldServer) return request.onload({ status: 200, responseText: '{"ok":false,"error":"Empty content"}' });
          for (const entry of payload.images) {
            if (!entry.data) continue;
            if (entry.data === window.corrupt) entry.data = window.corruptedData;
            await cacheDigest(entry.data);
          }
        } else {
          requests.push(payload);
        }
        request.onload({ status: 200, responseText: doPost({ postData: { contents: JSON.stringify(payload) } }) });
      };
      const interval = window.setInterval;
      window.setInterval = fn => interval(fn, 50);
    });
    await page.addScriptTag({ path: script });
    const save = async (whole = false, warning) => {
      await page.evaluate(() => { alerts.length = 0; });
      const count = await page.evaluate(() => requests.length);
      await page.waitForFunction(index => {
        const button = document.querySelectorAll("#nb-sync-drive-panel button")[index];
        return button && button.getBoundingClientRect().width > 0;
      }, whole ? 0 : 1, { timeout: 3000 });
      await page.evaluate(index => document.querySelectorAll("#nb-sync-drive-panel button")[index].click(), whole ? 0 : 1);
      await page.waitForFunction(n => requests.length > n || alerts.length, count, { timeout: 18000 });
      const messages = await page.evaluate(() => alerts);
      if (warning) assert.match(messages.join("\n"), warning);
      else assert.deepEqual(messages, []);
      assert.equal(await page.evaluate(() => requests.length), count + 1);
      return page.evaluate(n => requests[n], count);
    };
    await run(save, page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

const cases = {
  "页面全局 mavatar 开关不应过滤上传图片，读屏标题不重复": browser => fixture(browser, "/app/actual",
    '<body class="enable-mweb-header-mavatar sidenav-mavatar-migration-enabled"><main>' +
    '<div class="conversation-container message-actions-hover-boundary">' +
    chat('<user-query-content class="user-query-container"><div class="file-preview-container">' +
      '<user-query-file-carousel><user-query-file-preview><div class="file-preview-container">' +
      '<button class="preview-image-button large-preview-image">' +
      image(png, "所上传图片的预览图", 'data-test-id="uploaded-img" class="preview-image"') +
      '</button></div></user-query-file-preview></user-query-file-carousel></div>' +
      '<div class="query-content" id="user-query-content-0"><div class="query-text">' +
      '<h5 class="cdk-visually-hidden screen-reader-user-query-label">你说 一行提问</h5>' +
      '<p class="query-text-line" aria-hidden="true"><span>一行提问</span></p></div></div></user-query-content>') +
    '</div>' + chat('<div class="query-text"><h5 class="cdk-visually-hidden screen-reader-user-query-label">' +
    '你说 仅有读屏副本</h5></div>', '<div class="avatar-container">' + image(gif, "头像") + '</div>回答') + '</main></body>',
    async (save, page) => {
      const { content } = await save();
      assert.match(content, /### 👤 用户\n\n!\[所上传图片的预览图\]\(assets\/一行提问\/001\.png\)\n+一行提问\n/);
      assert.equal(content.split("\n").filter(v => v === "一行提问").length, 1);
      assert.match(content, /### 👤 用户\n\n仅有读屏副本\n/);
      assert.doesNotMatch(content, /你说|头像/);
      assert.match(content, /消息条数：4（用户 2，Gemini 2）/);
      const actual = await page.evaluate(() => files["Gemini_Sync/一行提问.md"].content);
      assert.match(actual, /导出版本：2\.9\n/);
      assert.match(actual, /GAS 版本：2\.9\n/);
    }),

  "诊断恢复消息预览、异常 HTML 片段及上传响应": browser => fixture(browser, "/app/sample-id",
    '<title>样本标题 - Gemini</title><main>' +
    chat('样本提问<button>这段按钮文字不会被提取为正文</button>', "样本回复") + '</main>',
    async (save, page) => {
      await page.evaluate(() => {
        window.syncLog = [];
        for (const level of ["log", "warn", "error"]) console[level] = (...args) => syncLog.push(args);
      });
      const request = await save();
      assert.match(request.content, /样本提问/);
      await page.evaluate(() => document.querySelector("#nb-sync-drive-panel button:last-child").click());
      await page.waitForFunction(() => alerts.length > 0);
      const { report, upload, message } = await page.evaluate(() => ({
        report: syncLog.find(([label]) => label === "[NB-Sync 诊断报告]")[1],
        upload: syncLog.find(([, data]) => data?.fileId)[1],
        message: alerts[0]
      }));
      assert.equal(report.url, "https://gemini.google.com/app/sample-id");
      assert.equal(report.route.chatId, "sample-id");
      assert.equal(report.sampleTurns[0].textPreview, "样本提问");
      assert.match(report.sampleTurns[0].htmlSnippet, /<button>/);
      assert.equal(report.sampleTurns[1].textPreview, "样本回复");
      assert.equal(upload.fileName, "样本标题.md");
      assert.ok(message.includes(report.targetDir));
    }),

  "诊断显示实际部署版本，不写入 Drive，旧版也能识别": browser => fixture(browser, "/app/diagnose",
    "<main>" + chat("版本测试") + "</main>", async (_, page) => {
      await page.waitForFunction(() => document.querySelector("#nb-sync-drive-panel button:last-child"));
      const result = await page.evaluate(async () => {
        const diagnostic = document.querySelector("#nb-sync-drive-panel button:last-child");
        const check = token => JSON.parse(doPost({ postData: { contents: JSON.stringify({ action: "version", token }) } }));
        const bad = check("wrong");
        const good = check("test");
        diagnostic.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        window.GM_xmlhttpRequest = r => r.onload({ status: 200, responseText: '{"ok":false,"error":"Unknown action"}' });
        diagnostic.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        return { bad, good, alerts, files: Object.keys(files), requests, label: diagnostic.textContent };
      });
      assert.equal(result.bad.ok, false);
      assert.equal(result.good.gasVersion, "2.9");
      assert.match(result.label, /v2\.9/);
      assert.match(result.alerts[0], /油猴 v2\.9 \/ GAS v2\.9/);
      assert.match(result.alerts[1], /旧部署未返回版本号/);
      assert.deepEqual(result.files, []);
      assert.deepEqual(result.requests.map(req => req.action), ["version"]);
    }),

  "上传图和生成图按原位引用，去重后再保存仅发摘要": browser => fixture(browser, "/app/pictures",
    '<main><user-query><div class="file-preview-container"><button>' + image(png, "参考") +
    '忽略附件按钮</button></div><div class="query-text">图文 示例#1</div></user-query>' +
    '<model-response><div class="avatar">' + image(gif, "头像") + '</div>' +
    '<message-content>开头</message-content><generated-image><button>' + image(gif, "生成图") +
    '</button></generated-image><message-content>中间<strong>' + image(png, "再次引用") +
    '</strong>末尾</message-content></model-response></main>',
    async (save, page) => {
      const { content, fileName } = await save();
      assert.equal(fileName, "图文 示例#1");
      const prefix = "assets/图文%20示例%231/";
      assert.ok(content.includes("![参考](" + prefix + "001.png)"));
      assert.ok(content.includes("![生成图](" + prefix + "002.gif)"));
      assert.ok(content.includes("![再次引用](" + prefix + "001.png)"));
      assert.match(content, /用户[\s\S]*参考[\s\S]*图文 示例#1[\s\S]*开头[\s\S]*生成图[\s\S]*中间[\s\S]*再次引用[\s\S]*末尾/);
      assert.doesNotMatch(content, /头像|附件按钮|base64|\uE000|https:\/\/lh3/);
      await save();
      const result = await page.evaluate(() => ({
        written: imagePosts.map(request => request.images.filter(entry => entry.data).length),
        binary: Object.entries(files).filter(([key]) => key.includes("/assets/")).map(([key, file]) => [key, file.content])
      }));
      assert.deepEqual(result.written, [0, 2, 0]);
      assert.deepEqual(result.binary, [
        ["Gemini_Sync/assets/图文 示例#1/001.png", png], ["Gemini_Sync/assets/图文 示例#1/002.gif", gif]
      ]);
    }),

  "混排保留气泡首行和预览图，排除头像、隐藏副本与工具图标": browser => fixture(browser, "/app/bubble",
    '<main><user-query role="button">原始首行<div class="file-preview-container">' +
    '<div style="width:100px;height:90px;background-image:url(https://lh3.googleusercontent.com/file=w100-h90)"></div>' +
    '<button class="file-icon">' + image(gif, "文件图标") + '</button>附件文字</div>后续问题</user-query>' +
    '<model-response><div class="avatar-container">' + image(gif, "头像") + '</div><div hidden>' +
    image(gif, "隐藏图片") + '</div><message-content><p>回复</p></message-content></model-response></main>',
    async (save, page) => {
      await page.evaluate(data => { imageResponses["https://lh3.googleusercontent.com/file=s0"] = data; }, png);
      const { content, fileName } = await save();
      assert.equal(fileName, "原始首行");
      assert.match(content, /用户\n\n原始首行\n+!\[图片\]\(assets\/原始首行\/001\.png\)\n+后续问题/);
      assert.doesNotMatch(content, /头像|隐藏图片|文件图标|附件文字/);
      assert.deepEqual(await page.evaluate(() => imageGets), ["https://lh3.googleusercontent.com/file=s0"]);
    }),

  "原图优先，原图不可用时回退预览，过滤失效链接": browser => fixture(browser, "/app/original",
    '<main>' + chat("原图", '<a href="https://lh3.googleusercontent.com/secret.png">' +
      image(gif, "高分图", 'data-original-src="https://lh3.googleusercontent.com/original"') + '</a>' +
      image(gif, "预览图", 'data-original-src="https://lh3.googleusercontent.com/missing"')) + '</main>',
    async (save, page) => {
      await page.evaluate(data => { imageResponses["https://lh3.googleusercontent.com/original"] = data; }, png);
      const { content } = await save();
      assert.ok(content.includes("![高分图](assets/原图/001.png)![预览图](assets/原图/002.gif)"));
      assert.doesNotMatch(content, /googleusercontent.com|base64/);
      assert.deepEqual(await page.evaluate(() => imageGets), [
        "https://lh3.googleusercontent.com/original", "https://lh3.googleusercontent.com/missing"
      ]);
    }),

  "下载失败和校验失败只标记对应图片，其他图片和文字仍保存": browser => fixture(browser, "/app/bad",
    '<main>' + chat("损坏测试", '文字<img width="100" height="90" alt="取不到" src="https://lh3.googleusercontent.com/bad">' +
      image(png, "校验错误") + image(gif, "正常") + '结束') + '</main>',
    async (save, page) => {
      await page.evaluate(([a, b]) => { window.corrupt = a; window.corruptedData = b; }, [png, gif]);
      const { content } = await save(false, /2 张图片未保存/);
      assert.match(content, /文字.*〔图片未保存：取不到〕.*〔图片未保存：校验错误〕.*!\[正常\].*结束/s);
      assert.equal(await page.evaluate(() => Object.keys(files).length), 2);
    }),

  "旧版部署保留纯图片消息并提示升级": browser => fixture(browser, "/app/photo",
    '<main><user-query>' + image(png, "只有图片") + '</user-query></main>',
    async (save, page) => {
      await page.evaluate(() => { window.oldServer = true; });
      const request = await save(false, /1 张图片未保存[\s\S]*重新部署/);
      assert.equal(request.fileName, "Chat_photo");
      assert.match(request.content, /用户\n\n〔图片未保存：只有图片〕/);
      assert.doesNotMatch(request.content, /assets\/|base64/);
    }),

  "整本保存时在关闭抽屉前读取临时图，同名笔记的资源目录分离": browser => fixture(browser, "/notebook/images",
    '<main><h1>笔记集</h1><div style="height:40px" data-test-id="note-card" data-note-id="a">同名</div>' +
    '<div style="height:40px" data-test-id="note-card" data-note-id="b">同名</div></main>',
    async (save, page) => {
      await page.evaluate(data => {
        for (const card of document.querySelectorAll("[data-note-id]")) {
          card.onclick = () => {
            const key = card.getAttribute("data-note-id");
            const bytes = Uint8Array.from(atob(data[key]), c => c.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([bytes], { type: key === "a" ? "image/png" : "image/gif" }));
            const editor = document.createElement("note-editor");
            editor.innerHTML = '<div class="note-content">前<img width="100" height="90" alt="配图" src="' +
              url + '">后</div><button aria-label="关闭">关闭</button>';
            editor.querySelector("button").onclick = () => {
              URL.revokeObjectURL(url);
              editor.remove();
            };
            document.body.appendChild(editor);
          };
        }
      }, { a: png, b: gif });
      const batch = await save(true);
      assert.deepEqual(batch.items.map(it => it.fileName), ["同名", "同名 (b)"]);
      assert.ok(batch.items[0].content.includes("前![配图](assets/同名/001.png)后"));
      assert.ok(batch.items[1].content.includes("前![配图](assets/同名%20%28b%29/001.gif)后"));
      await page.evaluate(() => document.querySelector('[data-note-id="b"]').click());
      const single = await save();
      assert.equal(single.fileName, "同名 (b)");
      assert.doesNotMatch(single.content, /blob:|base64/);
      assert.deepEqual(await page.evaluate(() => Object.keys(files).sort()), [
        "Gemini_Sync/Notebook/笔记集/assets/同名 (b)/001.gif", "Gemini_Sync/Notebook/笔记集/assets/同名/001.png",
        "Gemini_Sync/Notebook/笔记集/同名 (b).md", "Gemini_Sync/Notebook/笔记集/同名.md"
      ].sort());
      assert.equal(await page.evaluate(() => imagePosts.filter(p => p.images.some(i => i.data)).length), 2);
    }),

  "图片顺序变化仍沿用原文件，新图片不覆盖旧图": browser => fixture(browser, "/app/order",
    '<main>' + chat("序号", image(png, "最早")) + '</main>',
    async (save, page) => {
      await save();
      await page.evaluate(html => { document.querySelector("message-content").innerHTML = html; },
        image(gif, "新增") + image(png, "原图"));
      const result = await save();
      assert.match(result.content, /新增\]\(assets\/序号\/002\.gif\).*原图\]\(assets\/序号\/001\.png\)/s);
      assert.deepEqual(await page.evaluate(() => imagePosts.flatMap(p => p.images.map(i => i.data).filter(Boolean))), [png, gif]);
    }),

  "首行与后续行使用不同标签": browser => fixture(browser, "/app/test1",
    '<main>' + chat('<user-query-content>开头第一行<p class="query-text-line">第二行</p>' +
      '<p class="query-text-line">第三行</p></user-query-content>') + '</main>',
    async save => {
      const request = await save();
      assert.match(request.content, /### 👤 用户\n\n开头第一行\n+第二行\n+第三行/);
      assert.equal(request.fileName, "开头第一行");
      assert.doesNotMatch(request.content, /你说|复制/);
    }),

  "首行是正文中的角色字样，且存在隐藏副本": browser => fixture(browser, "/app/test2",
    '<main>' + chat('<div hidden><div class="query-text">隐藏副本</div></div>' +
      '<div class="query-text"><p class="query-text-line">你说：</p>' +
      '<p class="query-text-line">真的可以吗</p></div>') + '</main>',
    async save => {
      const { content } = await save();
      assert.match(content, /### 👤 用户\n\n你说：\n+真的可以吗/);
      assert.doesNotMatch(content, /隐藏副本/);
    }),

  "当前链接决定标题，忽略侧栏首项和回答标题": browser => fixture(browser, "/u/0/app/abc?hl=zh",
    '<nav><a href="/app/other"><span class="conversation-title">另一条</span></a>' +
    '<a href="/app/abc"><span class="conversation-title">本次/记录</span><button>更多</button></a></nav>' +
    '<main>' + chat('<div class="query-text">问题</div>', '<h1>回答标题</h1>') + '</main>',
    async save => {
      const request = await save();
      assert.equal(request.fileName, "本次 记录");
      assert.deepEqual(request.folderPath, []);
      assert.match(request.content, /^# 本次\/记录\n/);
    }),

  "单条笔记使用编辑器标题和正文，目录保留笔记本名称": browser => fixture(browser, "/notebook/book?noteId=abc",
    '<main><h1>研究笔记本</h1>' + chat("背景对话") + '</main>' +
    '<div role="dialog"><note-editor><input aria-label="笔记标题" value="选中笔记">' +
    '<div data-test-id="note-content"><p>简短</p></div></note-editor></div>',
    async (save, page) => {
      const request = await save();
      assert.equal(request.fileName, "选中笔记");
      assert.deepEqual(request.folderPath, ["Notebook", "研究笔记本"]);
      assert.match(request.content, /\n---\n\n简短\n$/);
      assert.doesNotMatch(request.content, /背景对话/);
      assert.deepEqual(await page.evaluate(() => Object.keys(files)), ["Gemini_Sync/Notebook/研究笔记本/选中笔记.md"]);
    }),

  "可见的折叠气泡保留首行，过滤工具栏、草稿及重复节点": browser => fixture(browser, "/app/c",
    '<title>多行测试 - Google Gemini</title><nav><div class="conversation-title">侧栏</div></nav>' +
    '<main><style>user-query {display:contents}</style>' +
    chat('<div role="button"><div class="query-text"><span class="query-text-line" aria-hidden="true">开头</span>' +
      '<span class="query-text-line">中间<br>结尾</span></div></div><div role="toolbar">工具栏</div>' +
      '<div contenteditable="true">未发送</div><div class="file-preview-container">附件</div>') +
    chat('<div class="query-text">继续</div>') + chat('<div class="query-text">继续</div>') + '</main>',
    async save => {
      const request = await save();
      assert.equal(request.fileName, "多行测试");
      assert.match(request.content, /用户\n\n开头\n+中间\n+结尾/);
      assert.equal(request.content.match(/开头/g).length, 1);
      assert.equal(request.content.match(/继续/g).length, 2);
      assert.doesNotMatch(request.content, /侧栏|工具栏|未发送|附件/);
    }),

  "长对话向上加载首轮后保持顺序，不重复追加旧快照": browser => fixture(browser, "/app/long",
    '<main style="height:160px;overflow-y:auto"><div style="height:500px">' + chat("第二轮") + '</div></main>',
    async (save, page) => {
      await page.evaluate(early => {
        const main = document.querySelector("main");
        main.onscroll = () => {
          if (!main.scrollTop) return;
          main.onscroll = null;
          main.insertAdjacentHTML("afterbegin", early);
        };
      }, chat('<p>第一行</p><div class="query-text">第二行</div>'));
      const { content } = await save();
      assert.match(content, /消息条数：4/);
      assert.match(content, /用户\n\n第一行\n+第二行[\s\S]*用户\n\n第二轮/);
    }),

  "对话与列表同屏时可单存主对话，也可一键保存整本": browser => fixture(browser, "/notebook/mixed",
    '<main><h1>研究记录</h1>' + chat("主对话问题") +
    '<div data-test-id="note-card" data-note-id="memo" style="height:40px">备忘录</div></main>',
    async (save, page) => {
      await page.evaluate(() => {
        document.querySelector("[data-note-id]").onclick = () => {
          const editor = document.createElement("note-editor");
          editor.innerHTML = '<div class="note-content">只存这一条</div><button aria-label="关闭">关闭</button>';
          editor.querySelector("button").onclick = () => editor.remove();
          document.body.appendChild(editor);
        };
      });
      const single = await save();
      assert.equal(single.fileName, "笔记本主对话");
      const batch = await save(true);
      assert.deepEqual(batch.items.map(item => item.fileName), [single.fileName, "备忘录"]);
      assert.match(batch.items[0].content, /主对话问题/);
      assert.match(batch.items[1].content, /只存这一条/);
      assert.doesNotMatch(batch.items[1].content, /主对话问题/);
      assert.equal(await page.evaluate(() => Object.keys(files).length), 2);
    }),

  "同地址抽屉按实际点击的卡片命名，整本和单条写入同一份笔记": browser => fixture(browser, "/notebook/box",
    '<main><h1>课题笔记本</h1><div data-test-id="note-card" data-note-id="todo" style="height:40px">' +
    '<span class="note-title">待办事项</span><span>预览</span></div></main>',
    async (save, page) => {
      await page.evaluate(() => {
        document.querySelector("[data-note-id]").onclick = () => {
          const drawer = document.createElement("div");
          drawer.setAttribute("role", "dialog");
          drawer.innerHTML = '<note-editor><div class="ql-editor" contenteditable="true"><p>核对资料</p></div>' +
            '<button aria-label="关闭">关闭</button></note-editor>';
          drawer.querySelector("button").onclick = () => drawer.remove();
          document.body.appendChild(drawer);
        };
      });
      const batch = await save(true);
      assert.equal(batch.fileName, "待办事项");
      await page.evaluate(() => document.querySelector("[data-note-id]").click());
      const single = await save();
      assert.equal(single.fileName, batch.fileName);
      assert.match(single.content, /核对资料/);
      assert.doesNotMatch(single.content, /预览|关闭/);
      assert.deepEqual(await page.evaluate(() => Object.keys(files)), ["Gemini_Sync/Notebook/课题笔记本/待办事项.md"]);
    }),

  "同标题的不同对话分别保存，重存只更新对应文件": browser => fixture(browser, "/app/one",
    '<title>测试.md - Gemini</title><main>' + chat("第一次") + '</main>',
    async (save, page) => {
      await save();
      await page.evaluate(() => {
        history.pushState({}, "", "/app/two");
        document.querySelector("user-query").textContent = "另一个对话";
      });
      await save();
      await page.evaluate(() => { document.querySelector("user-query").textContent = "已更新"; });
      await save();
      const result = await page.evaluate(() => Object.entries(files).map(([name, file]) => [name, file.content]));
      assert.deepEqual(result.map(([name]) => name), ["Gemini_Sync/测试.md", "Gemini_Sync/测试 (two).md"]);
      assert.match(result[0][1], /第一次/);
      assert.match(result[1][1], /已更新/);
    }),

  "整本保存等待临时路由跳转完毕，过滤初始的错误对话": browser => fixture(browser, "/notebook/book",
    '<main><h1>测试本</h1><a href="/app/right">正确条目</a></main>',
    async (save, page) => {
      await page.evaluate(({ stale, ready }) => {
        document.querySelector("main a").onclick = event => {
          event.preventDefault();
          history.pushState({}, "", "/app/wrong");
          document.querySelector("main").innerHTML = stale;
          setTimeout(() => {
            history.replaceState({}, "", "/app/right");
            document.querySelector("main").innerHTML = ready;
          }, 1200);
        };
        document.addEventListener("click", event => {
          if (!event.target.matches('a[href="/notebook/book"]')) return;
          event.preventDefault();
          history.pushState({}, "", "/notebook/book");
          document.querySelector("main").innerHTML = '<h1>测试本</h1><a href="/app/right">正确条目</a>';
        });
      }, { stale: chat("上一个问题"), ready: '<a href="/notebook/book">测试本</a>' + chat("目标问题") });
      const request = await save(true);
      assert.equal(request.fileName, "正确条目");
      assert.match(request.content, /目标问题/);
      assert.doesNotMatch(request.content, /上一个问题/);
    }),

  "从笔记本进入单条和整本一键保存使用同一标题": async browser => {
    const list = '<h1>项目集</h1><a href="/app/one">笔记一</a><a href="/app/two">笔记二</a>';
    const html = '<main>' + list + '</main>';
    await fixture(browser, "/notebook/book", html, async (save, page) => {
      await page.evaluate(({ list, template }) => {
        document.addEventListener("click", event => {
          const link = event.target.closest("a");
          if (!link) return;
          event.preventDefault();
          history.pushState({}, "", link.href);
          document.querySelector("main").innerHTML = location.pathname === "/notebook/book" ? list :
            '<a href="/notebook/book">项目集</a>' + template.replace("提问", location.pathname.slice(5));
        });
      }, { list, template: chat('<div class="query-text">提问</div>') });
      const batch = await save(true);
      assert.deepEqual(batch.folderPath, ["Notebook", "项目集"]);
      assert.deepEqual(batch.items.map(item => item.fileName), ["笔记一", "笔记二"]);
      assert.match(batch.items[0].content, /用户\n\none/);
      assert.match(batch.items[1].content, /用户\n\ntwo/);
      await page.evaluate(() => document.querySelector('a[href="/app/two"]').click());
      const single = await save();
      assert.equal(single.fileName, batch.items[1].fileName);
      assert.deepEqual(single.folderPath, batch.folderPath);
      assert.deepEqual(await page.evaluate(() => Object.keys(files)), [
        "Gemini_Sync/Notebook/项目集/笔记一.md", "Gemini_Sync/Notebook/项目集/笔记二.md"
      ]);
    });
  }
};

(async () => {
  const browser = await chromium.launch({
    headless: true, channel: process.env.CHROME_PATH ? undefined : "chrome",
    executablePath: process.env.CHROME_PATH
  });
  try {
    for (const [name, test] of Object.entries(cases)) {
      try {
        await test(browser);
        console.log("PASS", name);
      } catch (error) {
        process.exitCode = 1;
        console.error("FAIL", name, error.message);
      }
    }
  } finally {
    await browser.close();
  }
})();
