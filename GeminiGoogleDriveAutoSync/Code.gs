// Google Apps Script (GAS) 后端脚本，支持图片，兼容旧版 Markdown 请求。
const GAS_VERSION = "2.9";
// 目录保存逻辑：
//   - 未归入笔记本的普通单条对话 -> Gemini_Sync/<对话标题>.md
//   - 归属于笔记本的对话 / 整本同步 -> Gemini_Sync/Notebook/<对应笔记本名>/<文件名>.md

const ROOT_FOLDER_NAME = "Gemini_Sync";
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_HASH_PREFIX = "Gemini_Sync SHA-256 ";

// 在 GAS「项目设置 → 脚本属性」里配置 SECRET_TOKEN，仓库中的兼容占位值始终留空。
const FALLBACK_SECRET_TOKEN = "";

function getExpectedToken_() {
  const propToken = PropertiesService.getScriptProperties().getProperty("SECRET_TOKEN");
  return (propToken || FALLBACK_SECRET_TOKEN || "").trim();
}

function sanitizeSegment_(name) {
  return String(name || "")
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function getOrCreateFolder_(parentFolder, name) {
  const cleanName = sanitizeSegment_(name);
  if (!cleanName) return parentFolder;

  const iter = parentFolder
    ? parentFolder.getFoldersByName(cleanName)
    : DriveApp.getFoldersByName(cleanName);

  if (iter.hasNext()) {
    return iter.next();
  }
  return parentFolder
    ? parentFolder.createFolder(cleanName)
    : DriveApp.createFolder(cleanName);
}

function resolveTargetFolder_(folderPath, subFolder) {
  let folder = getOrCreateFolder_(null, ROOT_FOLDER_NAME);

  let segments = [];
  if (Array.isArray(folderPath) && folderPath.length > 0) {
    segments = folderPath;
  } else if (typeof subFolder === "string" && subFolder.trim()) {
    segments = subFolder.split("/");
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = sanitizeSegment_(segments[i]);
    if (!seg || seg === "." || seg === "..") continue;
    folder = getOrCreateFolder_(folder, seg);
  }
  return folder;
}

function upsertMarkdownFile_(folder, rawFileName, content) {
  const baseName = sanitizeSegment_(rawFileName) || "Untitled";
  const fileName = /\.md$/i.test(baseName) ? baseName : baseName + ".md";
  // 由实际写入文件的部署标注版本，限制在新客户端生成的元数据区。
  const end = content.indexOf("\n\n---\n\n");
  if (end > 0) {
    const header = content.slice(0, end);
    if (header.includes("\n- 导出版本：") && !header.includes("\n- GAS 版本：")) {
      content = header + "\n- GAS 版本：" + GAS_VERSION + content.slice(end);
    }
  }

  const existing = folder.getFilesByName(fileName);
  if (existing.hasNext()) {
    const file = existing.next();
    file.setContent(content);
    return file;
  }
  return folder.createFile(fileName, content, "text/markdown");
}

// 只接收客户端读到的图片字节，后端不访问网页给出的地址。
function imageType_(bytes) {
  const b = bytes.slice(0, 16).map(n => n & 255);
  const header = String.fromCharCode.apply(null, b);
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return ["png", "image/png"];
  if (header.startsWith("\xff\xd8\xff")) return ["jpg", "image/jpeg"];
  if (/^GIF8[79]a/.test(header)) return ["gif", "image/gif"];
  if (header.startsWith("RIFF") && header.slice(8, 12) === "WEBP") return ["webp", "image/webp"];
  if (/^ftypavi[fs]/.test(header.slice(4))) return ["avif", "image/avif"];
  throw new Error("Unsupported image");
}

function writeImage_(folder, entry, number) {
  if (typeof entry.data !== "string" || entry.data.length > MAX_IMAGE_BYTES / 3 * 4) {
    throw new Error("Invalid image size");
  }
  const bytes = Utilities.base64Decode(entry.data);
  const type = imageType_(bytes);
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map(n => ("0" + (n & 255).toString(16)).slice(-2)).join("");
  if (digest !== entry.hash) throw new Error("Image checksum mismatch");
  const name = String(number).padStart(3, "0") + "." + type[0];
  const file = folder.createFile(Utilities.newBlob(bytes, type[1], name));
  file.setDescription(IMAGE_HASH_PREFIX + digest);
  return name;
}

// 第一次只传摘要，后续只发送缺失的图片。锁内重新检查，避免两次同步同时分配同一编号。
function syncImages_(payload) {
  const entries = payload.images;
  const base = sanitizeSegment_(payload.fileName);
  if (!base || base === "." || base === ".." || !Array.isArray(entries) ||
      !entries.length || entries.some(e => !e || !/^[a-f0-9]{64}$/.test(e.hash))) {
    throw new Error("Invalid image request");
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const target = resolveTargetFolder_(payload.folderPath, payload.subFolder);
    const folder = getOrCreateFolder_(getOrCreateFolder_(target, "assets"), base);
    const files = folder.getFiles();
    const known = new Map();
    let number = 0;
    while (files.hasNext()) {
      const file = files.next();
      const name = file.getName();
      const match = /^(\d{3,})\.(png|jpg|gif|webp|avif)$/.exec(name);
      if (!match) continue;
      number = Math.max(number, Number(match[1]));
      const desc = file.getDescription() || "";
      if (desc.startsWith(IMAGE_HASH_PREFIX)) known.set(desc.slice(IMAGE_HASH_PREFIX.length), name);
    }
    const images = entries.map(entry => {
      const hash = entry.hash;
      if (known.has(hash)) return { hash, fileName: known.get(hash) };
      if (entry.data === undefined) return { hash, fileName: null };
      try {
        const fileName = writeImage_(folder, entry, ++number);
        known.set(hash, fileName);
        return { hash, fileName };
      } catch (err) {
        return { hash, error: err.message || "Image write failed" };
      }
    });
    return { ok: true, images };
  } finally {
    lock.releaseLock();
  }
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify({ ...obj, gasVersion: GAS_VERSION })).setMimeType(
    ContentService.MimeType.JSON
  );
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: "Empty request body" });
    }

    const payload = JSON.parse(e.postData.contents);
    const expectedToken = getExpectedToken_();
    if (!expectedToken) {
      return jsonResponse_({
        ok: false,
        error: "Server SECRET_TOKEN is not configured in GAS Script Properties"
      });
    }
    if (payload.token !== expectedToken) {
      return jsonResponse_({ ok: false, error: "Invalid token" });
    }

    // 诊断只验证凭据并返回版本，不查找或创建 Drive 目录。
    if (payload.action === "version") return jsonResponse_({ ok: true });
    if (payload.action === "images") return jsonResponse_(syncImages_(payload));
    if (payload.action) throw new Error("Unknown action");
    const targetFolder = resolveTargetFolder_(payload.folderPath, payload.subFolder);

    // 批量写入模式：单次请求在同一个目标目录下分别保存多个独立 .md 文件（大幅减少 GAS 冷启动与查目录耗时）
    if (Array.isArray(payload.items)) {
      if (payload.items.length === 0) {
        return jsonResponse_({ ok: false, error: "Empty items array" });
      }
      const results = [];
      for (let i = 0; i < payload.items.length; i++) {
        const item = payload.items[i];
        const itemContent = item && typeof item.content === "string" ? item.content : "";
        if (!itemContent) continue;
        const file = upsertMarkdownFile_(targetFolder, item.fileName, itemContent);
        results.push({
          fileId: file.getId(),
          fileName: file.getName(),
          url: file.getUrl()
        });
      }
      return jsonResponse_({
        ok: true,
        batch: true,
        count: results.length,
        folderName: targetFolder.getName(),
        files: results
      });
    }

    const content = typeof payload.content === "string" ? payload.content : "";
    if (!content) {
      return jsonResponse_({ ok: false, error: "Empty content" });
    }

    const file = upsertMarkdownFile_(targetFolder, payload.fileName, content);

    return jsonResponse_({
      ok: true,
      fileId: file.getId(),
      fileName: file.getName(),
      folderName: targetFolder.getName(),
      url: file.getUrl()
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}
