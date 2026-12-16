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
  const toBase64 = bytes => {
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 32768) {
      chunks.push(String.fromCharCode(...bytes.slice(i, i + 32768).map(n => n & 255)));
    }
    return btoa(chunks.join(""));
  };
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
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

// 所有网络均在隔离页被拦截。仿真的是网页接口和油猴宿主，运行真实用户脚本与 GAS。
function fakeNetwork(config) {
  const storage = window.storage = {
    gas_webhook_url: "https://example.invalid/exec", secret_token: "test", ...config.storage
  };
  window.requests = [];
  window.imagePosts = [];
  window.imageGets = [];
  window.imageResponses = config.images || {};
  window.alerts = [];
  window.calls = [];
  window.reports = [];
  window.queue = config.replies || [];
  window.alert = message => alerts.push(message);
  window.GM_getValue = (key, fallback) => storage[key] ?? fallback;
  window.GM_setValue = (key, value) => { storage[key] = value; };
  window.GM_deleteValue = key => { delete storage[key]; };
  window.console.log = (label, detail) => {
    if (label === "[NB-Sync 诊断报告]") reports.push(detail);
  };
  const response = async (url, body, signal) => {
    const u = new URL(url);
    if (!body) {
      const ok = u.origin === "https://gemini.google.com" && config.geminiPage;
      return { status: ok ? 200 : 403, text: ok || "missing session" };
    }
    const fields = new URLSearchParams(body);
    const [[request]] = JSON.parse(fields.get("f.req"));
    const [method, input] = request;
    const args = JSON.parse(input);
    calls.push({
      method, args, host: u.hostname, path: u.pathname, source: u.searchParams.get("source-path"),
      session: fields.get("at"), build: u.searchParams.get("bl"), account: u.searchParams.get("authuser")
    });
    if (u.searchParams.get("rpcids") !== method || request[3] !== "generic") return { status: 400, text: "" };
    const index = queue.findIndex(r => r.rpc === method && (!r.args || JSON.stringify(r.args) === input));
    if (index < 0) return { status: 404, text: "unhandled" };
    const reply = queue.splice(index, 1)[0];
    if (reply.delay) await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, reply.delay);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
    });
    const frame = JSON.stringify([["wrb.fr", method, JSON.stringify(reply.data), null, null, null, "generic"]]);
    return {
      status: reply.status || 200,
      text: reply.str ?? (")]}'\n\n" + new TextEncoder().encode(frame).length + "\n" + frame + '\n12\n[["di",81]]\n')
    };
  };
  window.fetch = async (url, options) => {
    const result = await response(url, options?.body, options?.signal);
    return { status: result.status, text: async () => result.text };
  };
  window.GM_xmlhttpRequest = async request => {
    if (new URL(request.url).hostname === "gemini.google.com") {
      const result = await response(request.url, request.data);
      request.onload({ status: result.status, responseText: result.text, finalUrl: request.url });
      request.onloadend?.();
      return;
    }
    if (request.method === "GET") {
      imageGets.push(request.url);
      const data = imageResponses[request.url] || config.defaultImage;
      if (!data) return request.onerror();
      return request.onload({ status: 200, response: Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer });
    }
    if (request.url !== "https://example.invalid/exec") throw new Error("unexpected endpoint");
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
}

async function fixture(browser, route, config, run) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const session = config.noSession ? "" : '<script>window.WIZ_global_data={"SNlM0e":"session-page","FdrFJe":"123","cfb2h":"build-A"};</script>';
    const html = '<!doctype html><meta charset="utf-8">' + session + (config.html || "<main></main>");
    await page.route("**/*", r => r.fulfill({ contentType: "text/html", body: html }));
    await page.goto(route.startsWith("https:") ? route : "https://gemini.google.com" + route);
    await page.evaluate(fakeDrive);
    await page.addScriptTag({ path: gas });
    await page.evaluate(fakeNetwork, config);
    await page.addScriptTag({ path: script });
    const click = async (mode = "whole") => {
      const index = { whole: 0, single: 1, abort: 3, diagnose: 5 }[mode];
      await page.waitForFunction(i => {
        const b = document.querySelectorAll("#nb-sync-drive-panel button")[i];
        return b?.getBoundingClientRect().width > 0;
      }, index, { timeout: 3000 });
      await page.evaluate(i => document.querySelectorAll("#nb-sync-drive-panel button")[i].click(), index);
    };
    const finish = () => page.waitForFunction(() =>
      document.querySelector("#nb-sync-drive-panel button:last-child")?.style.display === "inline-block",
      null, { timeout: 6000 });
    const save = async (mode = "whole", warning) => {
      await page.evaluate(() => { alerts.length = 0; });
      await click(mode);
      await finish();
      const messages = await page.evaluate(() => alerts);
      if (warning) assert.match(messages.join("\n"), warning);
      else assert.deepEqual(messages, []);
    };
    await run({ page, save, click, finish });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}


// 合成网页的最小响应结构。测试中不含任何真实账号、笔记本或会话数据。
const dirArgs = (book, cursor = null) => [cursor ? 100 : 10, cursor, [null, null, 1, "notebooks/" + book, 1]];
const chatRow = (id, title = id, book = "book") => ["c_" + id, title, null, null, null, [100, 1], null, "notebooks/" + book];
const directory = (rows, next = null, cursor = null, book = "book") =>
  ({ rpc: "MaZiqc", args: dirArgs(book, cursor), data: [null, next, rows] });
const histArgs = (id, cursor = null) => ["c_" + id, 10, cursor, 1, [0], [4, 52, 12], null, 1];
const history = (id, rows, next = null, cursor = null) =>
  ({ rpc: "hNvQHb", args: histArgs(id, cursor), data: [rows, next, null, []] });
function turn(id, n, prompt, answer, options = {}) {
  const candidate = ["rc_" + n, [answer]];
  candidate[8] = [options.status ?? 2];
  candidate[12] = options.rich || [];
  candidate[37] = [["不应导出的思考内容"]];
  const candidates = options.alternate ? [["rc_other", ["未选分支"]], candidate] : [candidate];
  const parent = n > 1 ? ["c_" + id, "r_" + (n - 1), "rc_" + (n - 1)] : null;
  const attachments = [null, null, null, options.uploads || null, options.context || null];
  const row = [["c_" + id, "r_" + n], parent, [[prompt, null, null, null, [attachments]]],
    [candidates, null, null, options.selected || candidate[0]], [1000 + n, 0]];
  if (options.book) {
    row[7] = "notebooks/" + options.book;
    row[9] = [options.bookName];
  }
  return row;
}
const chat = (id, q = "问题", a = "回答", options = {}) => history(id, [turn(id, 1, q, a, options)]);
const picA = "https://lh3.googleusercontent.com/one";
const picB = "https://lh3.googleusercontent.com/two";
const thumb = "https://encrypted-tbn0.gstatic.com/preview";
function upload(url) {
  const entry = [null, 1, "private-file-name", url];
  entry[11] = "image/png";
  return entry;
}
const readFiles = page => page.evaluate(() =>
  Object.fromEntries(Object.entries(files).filter(([k]) => k.endsWith(".md")).map(([k, v]) => [k, v.content])));
const content = async page => Object.values(await readFiles(page))[0];
const noWrites = async page => assert.deepEqual(await page.evaluate(() =>
  [Object.keys(files).length, imagePosts.length, requests.filter(r => r.action !== "version").length]), [0, 0, 0]);
const nbPage = "https://notebook.google.com/notebook/book";
const noteOptions = [2, null, [1], [1, null, null, null, null, null, null, null, null, null, [1, 3]]];
const nbList = (sources = [], notes = null) => [
  { rpc: "rLM1Ne", args: ["book", null, noteOptions, null, 0, [[null, null, [1]]]], data: [["研究", sources, "book"]] },
  { rpc: "cFji9", args: ["book", null, null, noteOptions], data: [notes, [1, 2]] }
];
const noMain = { rpc: "hPTbtc", data: [[]] };
const note = (id, name, body) => [id, [id, body, null, null, name], 1];
const source = (id, name, chatId) => {
  const meta = [];
  meta[4] = chatId ? 18 : 4;
  if (chatId) meta[13] = ["c_" + chatId];
  return [[id], name, meta, [null, 2]];
};
const bookHtml = '<main><h1>研究</h1></main>';

const cases = {
  "上传图在高分辨率地址失败后用原始地址，保留超过 128 KiB 的字节并校验 SHA-256": async browser => {
    const url = "https://lh3.googleusercontent.com/gg/upload";
    await fixture(browser, "/app/big", { replies: [chat("big", "", "收到", { uploads: [upload(url)] })] },
      async ({ page, save }) => {
        await page.evaluate(key => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 256;
          const ctx = canvas.getContext("2d");
          const image = ctx.createImageData(256, 256);
          for (let n = 0; n < image.data.length; n += 65536) {
            crypto.getRandomValues(image.data.subarray(n, n + 65536));
          }
          ctx.putImageData(image, 0, 0);
          imageResponses[key] = canvas.toDataURL().split(",")[1];
        }, url);
        await save("single");
        const r = await page.evaluate(key => {
          const file = files["Gemini_Sync/assets/Chat_big/001.png"];
          return {
            reads: imageGets, length: atob(file.content).length, same: file.content === imageResponses[key],
            hasDigest: /^Gemini_Sync SHA-256 [0-9a-f]{64}$/.test(file.getDescription())
          };
        }, url);
        assert.deepEqual(r.reads, [url + "=s0", url]);
        assert.ok(r.length > 128 * 1024 && r.same && r.hasDigest);
      });
  },

  "图片顺序改变只上传新增图，已有文件名保持不变": browser =>
    fixture(browser, "/app/order", {
      replies: [
        chat("order", "序号", "一", { uploads: [upload(picA)] }),
        chat("order", "序号", "二", { uploads: [upload(picB), upload(picA)] })
      ], images: { [picA]: png, [picB]: gif }
    }, async ({ page, save }) => {
      await save("single");
      await save("single");
      assert.match(await content(page), /002\.gif[\s\S]+001\.png/);
      assert.deepEqual(await page.evaluate(() => imagePosts.flatMap(p => p.images.map(i => i.data).filter(Boolean))), [png, gif]);
    }),

  "Markdown 图片占位符直接换成单个引用，生成图缺省定位时仍保留": async browser => {
    const link = "http://googleusercontent.com/image_generation_content/0";
    const rich = [];
    rich[7] = [[[[null, null, null, [null, null, "第一张", picA]], [link]],
      [[null, null, null, [null, null, "第二张", picB]], []]]];
    await fixture(browser, "/app/gen", {
      replies: [chat("gen", "生成", "图前 ![原文](" + link + ") 图后", { rich })], images: { [picA]: png, [picB]: gif }
    }, async ({ page, save }) => {
      await save("single");
      assert.match(await content(page), /图前 !\[原文\]\(assets\/生成\/001.png\) 图后\n\n!\[第二张\]\(assets\/生成\/002.gif\)/);
    });
  },

  "切换账号时取消所有未完成的读取且不提交到 Drive": browser =>
    fixture(browser, "/u/1/notebook/book", {
      replies: [directory([chatRow("a")]), { ...chat("a"), delay: 160 }]
    }, async ({ page, click, finish }) => {
      await click();
      await page.waitForFunction(() => calls.length === 2);
      await page.evaluate(() => history.pushState({}, "", "/u/2/notebook/other"));
      await finish();
      assert.match(await page.evaluate(() => alerts.join("\n")), /账号已切换/);
      await noWrites(page);
    }),

  "笔记本普通来源处理未结束时跳过该来源，不覆盖已有文件": browser =>
    fixture(browser, nbPage + "?sourceId=src", {
      replies: nbList([[["src"], "未就绪", [null, null, null, null, 3], [null, 1]]])
    }, async ({ page, save }) => {
      await save("single", /来源仍在处理/);
      await noWrites(page);
    }),

  "空目录不生成空文件或上传错误的主页面": browser => fixture(browser, "/notebook/empty", {
    html: "<main><h1>空笔记本</h1><a href='/app/unrelated'>无关</a></main>",
    replies: [directory([], null, null, "empty")]
  }, async ({ page, save }) => {
    await save("whole", /没有可保存/);
    await noWrites(page);
  }),

  "从笔记本进入单条时，目录与正文分开取值，空页面也能按原目录归档": browser =>
    fixture(browser, "/notebook/book", {
      html: bookHtml + '<a href="/app/link"><h2>项目对话</h2>昨天</a>',
      replies: [chat("link", "只有接口里的问题")]
    }, async ({ page, save }) => {
      await page.evaluate(() => {
        const a = document.querySelector("a");
        a.onclick = event => {
          event.preventDefault();
          history.pushState({}, "", a.href);
          document.querySelector("main").replaceChildren();
          document.title = "Google Gemini";
          a.remove();
        };
        a.click();
      });
      await save("single");
      const files = await readFiles(page);
      assert.match(files["Gemini_Sync/Notebook/研究/项目对话.md"], /只有接口里的问题/);
    }),

  "单条对话有服务器笔记本元数据时使用其目录，账号索引互不干扰": browser =>
    fixture(browser, "/u/2/chat/solo", {
      storage: { chat_notebook_map_v1: { solo: { notebookId: "old", notebookTitle: "旧目录", itemTitle: "旧名称" } } },
      replies: [chat("solo", "新标题", "测试", {book: "book", bookName: "新目录"})]
    }, async ({ page, save }) => {
      await save("single");
      assert.deepEqual(Object.keys(await readFiles(page)), ["Gemini_Sync/Notebook/新目录/新标题.md"]);
    }),

  "长对话按父指针对齐 23 轮，跨页重复项去重并选择实际延续版本": async browser => {
    const all = Array.from({ length: 23 }, (_, i) => turn("long", 23 - i, "继续", "回合" + (23 - i)));
    all[11][3][0].push(["rc_edited", ["选择的旧分支"]]);
    all[10][1][2] = "rc_edited";
    await fixture(browser, "/app/long", {
      replies: [
        history("long", all.slice(0, 10), "A"), history("long", all.slice(9, 19), "B", "A"),
        history("long", all.slice(18), null, "B")
      ]
    }, async ({ page, save }) => {
      await save("single");
      const md = await content(page);
      assert.match(md, /消息条数：46（用户 23，Gemini 23）/);
      assert.match(md, /回合1\n[\s\S]*选择的旧分支[\s\S]*回合23\n/);
      assert.doesNotMatch(md, /回合12\n/);
      assert.equal((md.match(/^继续$/gm) || []).length, 23);
    });
  },

  "完整读取后移除已退出笔记本的旧索引，不清除其他笔记本": browser =>
    fixture(browser, "/notebook/book", {
      html: bookHtml, storage: { chat_notebook_map_v1: { a: {notebookId: "book"}, b: {notebookId: "other"} } },
      replies: [directory([chatRow("c")]), chat("c")]
    }, async ({ page, save }) => {
      await save("whole");
      assert.deepEqual(await page.evaluate(() => Object.keys(storage.chat_notebook_map_v1).sort()), ["b", "c"]);
    }),

  "整本按笔记本 ID 分页，去除重叠项，按目录顺序分 8+3 上传，不点击或滚动页面": async browser => {
    const ids = Array.from({ length: 11 }, (_, i) => "id" + (i + 1));
    const rows = ids.map(id => chatRow(id, "例子 " + id));
    await fixture(browser, "/notebook/book", {
      html: '<main><h1>研究</h1><a href="/app/trap">干扰项</a><user-query>错误正文</user-query></main>' +
        '<script>window.browsed=0;document.querySelector("a").onclick=()=>browsed++;window.onscroll=()=>browsed++</script>',
      replies: [directory(rows.slice(0, 10), "p2"), directory(rows.slice(9), null, "p2"),
        ...ids.map((id, i) => ({ ...chat(id, "问题" + i), delay: i === 0 ? 80 : 1 }))]
    }, async ({ page, save }) => {
      await save();
      const result = await page.evaluate(() => ({
        order: requests.flatMap(r => r.items.map(it => it.fileName)), chunks: requests.map(r => r.items.length),
        calls: calls.map(c => c.method), left: queue.length, path: location.pathname, browsed,
        cache: Object.keys(storage.chat_notebook_map_v1), dir: requests[0].folderPath,
        first: requests[0].items[0].content, last: requests[1].items[2].content
      }));
      assert.deepEqual(result.chunks, [8, 3]);
      assert.deepEqual(result.order, ids.map(id => "例子 " + id));
      assert.deepEqual(result.cache, ids);
      assert.deepEqual(result.calls, ["MaZiqc", "MaZiqc", ...ids.map(() => "hNvQHb")]);
      assert.equal(result.left, 0);
      assert.equal(result.browsed, 0);
      assert.equal(result.path, "/notebook/book");
      assert.deepEqual(result.dir, ["Notebook", "研究"]);
      assert.match(result.first, /\/app\/id1\n/);
      assert.match(result.last, /问题10/);
      assert.doesNotMatch(result.first, /干扰项|错误正文/);
    });
  },

  "跨页历史按 ID 对齐，保留重复提问、选中分支、原 Markdown 及版本，排除草稿和思考": browser =>
    fixture(browser, "/u/1/app/c?hl=zh", {
      html: '<title>版本/记录 - Google Gemini</title><main><user-query>草稿</user-query></main>',
      replies: [
        history("c", [turn("c", 3, "继续", "第三条", { alternate: true }), turn("c", 2, "继续", "第二条")], "old"),
        history("c", [turn("c", 2, "继续", "第二条"), turn("c", 1, "第一行\n第二行", "```js\nx()\n```\n\n| a | b |\n\n$x$")], null, "old")
      ]
    }, async ({ page, save }) => {
      await save("single");
      const files = await readFiles(page);
      const data = files["Gemini_Sync/版本 记录.md"];
      assert.match(data, /消息条数：6（用户 3，Gemini 3）/);
      assert.match(data, /第一行\n第二行[\s\S]*```js\nx\(\)\n```[\s\S]*\| a \| b \|[\s\S]*\$x\$[\s\S]*第二条[\s\S]*第三条/);
      assert.equal(data.match(/继续/g).length, 2);
      assert.match(data, /导出版本：3\.0\n- 消息条数：6（用户 3，Gemini 3）\n- GAS 版本：2\.9/);
      assert.doesNotMatch(data, /草稿|思考内容|未选分支|session-page|FdrFJe/);
      assert.deepEqual(await page.evaluate(() => calls.map(c => [c.account, c.session, c.source, c.build])),
        [["1", "session-page", "/u/1/app/c", "build-A"], ["1", "session-page", "/u/1/app/c", "build-A"]]);
    }),

  "本轮图片与累积上下文分离，保留纯图提问，缺省标题不会嵌入图片地址": browser =>
    fixture(browser, "/app/photos", {
      html: '<body class="enable-mweb-header-mavatar"><main><img alt="头像"><div>假正文</div></main></body>',
      images: { [picA]: png, [picB]: gif },
      replies: [history("photos", [
        turn("photos", 3, "后续问题", "三", { context: [upload(picA), upload(picB)] }),
        turn("photos", 2, "看第二张", "二", { uploads: [upload(picB)], context: [upload(picA), upload(picB)] }),
        turn("photos", 1, "", "一", { uploads: [upload(picA)], context: [upload(picA)] })
      ])]
    }, async ({ page, save }) => {
      await save("single");
      const md = await content(page);
      assert.equal(md.match(/!\[/g).length, 2);
      assert.match(md, /### 👤 用户\n\n!\[所上传图片的预览图\]\(assets\/看第二张\/001\.png\)\n\n---/);
      assert.match(md, /002\.gif\)\n\n看第二张/);
      assert.doesNotMatch(md, /头像|假正文|private-file-name|googleusercontent|[\uE000\uE001]/);
      assert.deepEqual(await page.evaluate(() => imageGets), [picA, picB]);
    }),

  "图库只取正文引用的图片，按原位写入，忽略未展示候选及正文中的代码示例": async browser => {
    const web = (name, img) => [[["https://untrusted.invalid/remote"]], null, null, [[img]],
      null, null, null, ["http://googleusercontent.com/" + name]];
    const rich = [null, [web("image_agent_tag_x", thumb), web("image_agent_tag_y", picA)]];
    const answer = '开头<Carousel><Image alt="例图" caption="注解" src="image_agent_tag_x"/></Carousel>结束' +
      '\n```html\n<Image src="image_agent_tag_y"/>\n```';
    await fixture(browser, "/app/carousel", {
      replies: [chat("carousel", "图文 示例#1", answer, { rich })], images: { [thumb]: png }
    }, async ({ page, save }) => {
      await save("single");
      const text = await content(page);
      assert.match(text, /开头!\[例图\]\(assets\/图文%20示例%231\/001.png\)\n\n注解结束/);
      assert.match(text, /```html\n<Image src="image_agent_tag_y"\/>\n```/);
      assert.deepEqual(await page.evaluate(() => imageGets), [thumb]);
    });
  },

  "生成图与上传图按哈希去重，重存不重复上传，稀疏字段及原图回退有效": async browser => {
    const original = picA + "=s0";
    const preview = picA + "=w100-h90";
    const link = "http://googleusercontent.com/image_generation_content/0";
    const picture = [[null, null, null, [null, null, "生成图", preview]], [link]];
    const data = chat("pic", "测试", "图前" + link + " 图后", { uploads: [upload(picB)], rich: [{ "8": [[picture]] }] });
    await fixture(browser, "/app/pic", { replies: [data, data], images: { [preview]: png, [picB]: png } },
      async ({ page, save }) => {
        await save("single");
        await save("single");
        const md = await content(page);
        assert.match(md, /图前!\[生成图\]\(assets\/测试\/001\.png\) 图后/);
        assert.equal(md.match(/001\.png/g).length, 2);
        const r = await page.evaluate(() => ({
          uploads: imagePosts.map(p => p.images.filter(i => i.data).length), downloads: imageGets
        }));
        assert.deepEqual(r.uploads, [0, 1, 0]);
        assert.deepEqual(r.downloads.slice(0, 3), [picB, original, preview]);
      });
  },


  "不把非 Google 域名当作附件下载，图片损坏或失败时标注缺图并继续保存文字": browser =>
    fixture(browser, "/app/missing", {
      images: { [picA]: png, [picB]: gif },
      replies: [chat("missing", "图文", "文字仍保存", {
        uploads: [upload("https://lh3.googleusercontent.com.evil.invalid/a"), upload(picA), upload(picB)]
      })]
    }, async ({ page, save }) => {
      await page.evaluate(([a, b]) => { window.corrupt = a; window.corruptedData = b; }, [png, gif]);
      await save("single", /2 张图片未保存/);
      const md = await content(page);
      assert.match(md, /图片未保存[\s\S]*图片未保存[\s\S]*!\[.*\]\(assets\/图文\/002.gif\)[\s\S]*文字仍保存/);
      assert.deepEqual(await page.evaluate(() => imageGets), [picA, picB]);
    }),

  "仅图片提问在旧版部署上会明确警告并保留消息": browser =>
    fixture(browser, "/app/photo", {
      replies: [chat("photo", "", "图片回复", { uploads: [upload(picA)] })], defaultImage: png
    }, async ({ page, save }) => {
      await page.evaluate(() => { window.oldServer = true; });
      await save("single", /1 张图片未保存[\s\S]*重新部署/);
      const md = await content(page);
      assert.match(md, /# Chat_photo[\s\S]*用户\n\n〔图片未保存：.*〕/);
      assert.doesNotMatch(md, /assets\/|base64/);
    }),

  "同标题不同 ID 的资源目录分开，整本和单条重存同一文件，不更新错误页面": browser =>
    fixture(browser, "/notebook/book", {
      html: bookHtml, images: { [picA]: png, [picB]: gif },
      replies: [
        directory([chatRow("one", "同名"), chatRow("two", "同名")]),
        chat("one", "第一篇", "回答", { uploads: [upload(picA)] }),
        chat("two", "第二篇", "回答", { uploads: [upload(picB)] }),
        chat("two", "更新", "回答", { uploads: [upload(picB)] })
      ]
    }, async ({ page, save }) => {
      await save();
      await page.evaluate(() => history.pushState({}, "", "/app/two"));
      await save("single");
      const files = await readFiles(page);
      const folder = "Gemini_Sync/Notebook/研究/";
      assert.equal(Object.keys(files).length, 2);
      assert.match(files[folder + "同名.md"], /assets\/同名\/001.png[\s\S]*第一篇/);
      assert.match(files[folder + "同名 (two).md"], /assets\/同名%20%28two%29\/001.gif[\s\S]*更新/);
      assert.deepEqual(await page.evaluate(() => imagePosts.map(r=>r.images.filter(x=>x.data).length)), [0,1,0,1,0]);
    }),

  "目录出现不属于该笔记本的条目时整批停止，不读取账号近期对话": browser =>
    fixture(browser, "/notebook/book", {
      replies: [directory([chatRow("ok"), chatRow("global", "recent", "other")])]
    }, async ({ page, save }) => {
      await save("whole", /归属/);
      await noWrites(page);
      assert.deepEqual(await page.evaluate(() => calls.map(x => x.method)), ["MaZiqc"]);
    }),

  "目录游标重复时中断，不写入半份索引": browser =>
    fixture(browser, "/notebook/book", {
      replies: [directory([chatRow("a")], "repeat"), directory([chatRow("a")], "repeat", "repeat")]
    }, async ({ page, save }) => {
      await save("whole", /分页异常/);
      await noWrites(page);
      assert.equal(await page.evaluate(() => storage.chat_notebook_map_v1), undefined);
    }),

  "分页中途失败、游标循环或消息链不连续时均不覆盖原文件": browser =>
    fixture(browser, "/app/incomplete", {
      replies: [
        history("incomplete", [turn("incomplete", 2, "新", "新答")], "older"),
        { rpc: "hNvQHb", status: 403 },
        history("incomplete", [turn("incomplete", 2, "新", "新答")], "older"),
        history("incomplete", [turn("incomplete", 1, "旧", "旧答")], "older", "older"),
        history("incomplete", [turn("incomplete", 2, "新", "新答")])
      ]
    }, async ({ page, save }) => {
      await save("single", /403/);
      await save("single", /分页异常/);
      await save("single", /缺页/);
      await noWrites(page);
    }),

  "拒绝串话、空响应、失效候选、生成中以及未登录 HTML": browser =>
    fixture(browser, "/app/x", {
      replies: [
        history("x", [turn("another", 1, "串话", "串话")]),
        history("x", []), chat("x", "问", "答", { selected: "rc_missing" }),
        chat("x", "问", "答", { status: 1 }),
        { rpc: "hNvQHb", str: "<html>sign in</html>" },
        { rpc: "hNvQHb", str: '[[\"wrb.fr\",\"other\",\"[]\"],[\"er\",\"hNvQHb\",1]]' }
      ]
    }, async ({ page, save }) => {
      for (const expected of [/其他对话/, /未取得/, /选中/, /尚未完成/, /登录状态/, /登录状态/]) await save("single", expected);
      await noWrites(page);
    }),

  "读取失败的对话不覆盖，成功条目独立保存并报告部分失败": browser =>
    fixture(browser, "/notebook/book", {
      html: bookHtml,
      replies: [directory([chatRow("bad"), chatRow("good")]), {rpc: "hNvQHb", args: histArgs("bad"), status: 403}, chat("good")]
    }, async ({ page, save }) => {
      await save("whole", /成功 1 条，失败 1 条[\s\S]*bad：.*403/);
      assert.deepEqual(Object.keys(await readFiles(page)), ["Gemini_Sync/Notebook/研究/good.md"]);
    }),

  "HTTP 429 后仅重试读取，保留多行正文和重复问题": browser =>
    fixture(browser, "/gem/custom/rate", {
      replies: [{ rpc: "hNvQHb", status: 429 }, chat("rate", "第一行\n第二行", "未重复")]
    }, async ({ page, save }) => {
      await save("single");
      assert.match(await content(page), /第一行\n第二行/);
      assert.deepEqual(await page.evaluate(() => [calls.length, requests.length]), [2, 1]);
    }),

  "未登录时停止，不从可见 UI 抓取伪正文": browser =>
    fixture(browser, "/app/nologin", {
      noSession: true, html: "<main><user-query>伪问题</user-query><model-response>伪回答</model-response></main>"
    }, async ({ page, save }) => {
      await save("single", /登录会话/);
      await noWrites(page);
    }),

  "中止能取消进行中的历史读取，不开始上传": browser => fixture(browser, "/notebook/book", {
    replies: [directory([chatRow("a")]), { ...chat("a"), delay: 12000 }]
  }, async ({ page, click, finish }) => {
    await click("whole");
    await page.waitForFunction(() => calls.length === 2);
    await click("abort");
    await finish();
    assert.match(await page.evaluate(() => document.querySelectorAll("#nb-sync-drive-panel button")[2].textContent), /已中止/);
    await noWrites(page);
  }),

  "上次配置及目标范围继续生效，隐藏未授权笔记本的保存操作": browser =>
    fixture(browser, "/notebook/no", { storage: { target_notebook_ids: ["yes"] } }, async ({ page }) => {
      assert.equal(await page.evaluate(() => !!document.querySelector("#nb-sync-drive-panel")), false);
      assert.equal(await page.evaluate(() => calls.length), 0);
      await noWrites(page);
    }),

  "诊断只查询 GAS 版本和接口统计，保留消息预览，不上传正文和图片": browser =>
    fixture(browser, "/app/diag", {
      replies: [chat("diag", "样本提问", "样本回复", { uploads: [upload(picA)] })]
    }, async ({ page, save }) => {
      await save("diagnose", /油猴 v3\.0 \/ GAS v2\.9/);
      const result = await page.evaluate(() => ({
        report: reports[0], actions: requests.map(x => x.action), reads: imageGets,
        bad: JSON.parse(doPost({ postData: { contents: JSON.stringify({ action: "version", token: "bad" }) } }))
      }));
      assert.equal(result.bad.ok, false);
      assert.equal(result.report.userTurns, 1);
      assert.equal(result.report.uploadedImages, 1);
      assert.match(result.report.sampleTurns[0].textPreview, /样本提问/);
      assert.equal(result.report.sampleTurns[1].textPreview, "样本回复");
      assert.doesNotMatch(JSON.stringify(result.report), /session-page|googleusercontent\.com|secret_token/);
      assert.deepEqual(result.actions, ["version"]);
      assert.deepEqual(result.reads, []);
      await noWrites(page);
    }),


  "Notebook 分类读取主对话、笔记、来源及 type 18 原文，两站会话隔离": browser =>
    fixture(browser, nbPage, {
      geminiPage: '{"SNlM0e":"session-gemini","cfb2h":"build-B"}',
      replies: [
        ...nbList([source("s", "原对话", "gc"), source("paper", "论文")],
          [note("note1", "笔记", "测试正文"), ["gone", null, 2], note("map", "图", '{"children":[]}')]),
        { rpc: "hPTbtc", data: [[["main"]]] },
        { rpc: "khqZz", args: [noteOptions, null, null, "main", 20],
          data: [[["n", null, 2, null, [["答复"]]]], "older"] },
        { rpc: "khqZz", args: [noteOptions, null, null, "main", 20, "older"],
          data: [[["n", null, 1, "提问"]], null] },
        chat("gc", "", "图片回答", { uploads: [upload(picA)] }),
        { rpc: "hizoJc", args: [["paper"], [2], noteOptions],
          data: [source("paper", "论文"), null, null, [[[[0, 2, [[[0, 2, ["正文", [true]]]]]]]]]] }
      ], images: { [picA]: png }
    }, async ({ page, save }) => {
      await save();
      const out = await readFiles(page);
      const dir = "Gemini_Sync/Notebook/研究/";
      assert.equal(Object.keys(out).length, 4);
      assert.match(out[dir + "笔记本主对话.md"], /提问[\s\S]+答复/);
      assert.match(out[dir + "原对话.md"], /gemini\.google\.com\/app\/gc[\s\S]+001\.png[\s\S]+图片回答/);
      assert.match(out[dir + "论文.md"], /\*\*正文\*\*/);
      assert.match(out[dir + "笔记.md"], /测试正文/);
      const seen = await page.evaluate(() => calls);
      assert.equal(seen.filter(r => r.method === "hizoJc").length, 1);
      assert.ok(seen.every(r => r.method === "hNvQHb"
        ? r.host === "gemini.google.com" && r.session === "session-gemini"
        : r.host === "notebook.google.com" && r.session === "session-page"));
    }),

  "Notebook 无法访问原聊天时拒绝以不完整的索引文字覆盖原聊天": browser =>
    fixture(browser, nbPage, { replies: [...nbList([source("s", "原对话", "gc")]), noMain] },
      async ({ page, save }) => {
        await save("whole", /登录会话/);
        assert.ok(!(await page.evaluate(() => calls.some(c => c.method === "hizoJc"))));
        await noWrites(page);
      }),

  "Notebook 单条笔记直接按 ID 选取，过滤同名干扰项和未保存的编辑器文字": browser =>
    fixture(browser, "https://notebooklm.google.com/notebook/book?noteId=b", {
      html: "<note-editor><div>未保存的草稿</div></note-editor>",
      replies: nbList([], [note("a", "同名", "错误的笔记"), note("b", "同名", "原始内容")])
    }, async ({ page, save }) => {
      await save("single");
      const md = await content(page);
      assert.match(md, /原始内容/);
      assert.doesNotMatch(md, /草稿|错误的笔记/);
      assert.deepEqual(await page.evaluate(() => calls.map(c => c.method)), ["rLM1Ne", "cFji9"]);
    }),

  "Notebook 主对话按分页读完整，无历史时不会新建空文件": browser =>
    fixture(browser, nbPage, { replies: [...nbList(), noMain] }, async ({ page, save }) => {
      await save("single", /没有可保存/);
      await noWrites(page);
    }),

  "跨账号或返回了其他笔记本时拒绝读取": browser =>
    fixture(browser, "https://notebook.google.com/notebook/else", {
      replies: [{ rpc: "rLM1Ne", data: [["错误", [source("s", "原对话", "gc")], "book"]] }]
    }, async ({ page, save }) => {
      await save("whole", /归属/);
      await noWrites(page);
    }),

  "诊断可以在未配置 GAS 的笔记本上完整试读，不下载资源": browser =>
    fixture(browser, "/notebook/book", {
      html: bookHtml, storage: { gas_webhook_url: "", secret_token: "" },
      replies: [directory([chatRow("test")]), chat("test", "提问", "回答", { uploads: [upload(picA)] })]
    }, async ({ page, save }) => {
      await save("diagnose", /未配置[\s\S]*接口读取 1 条，失败 0 条/);
      assert.deepEqual(await page.evaluate(() => [calls.length, requests.length, imageGets.length]), [2, 0, 0]);
      await noWrites(page);
    })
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
