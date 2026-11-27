// ==UserScript==
// @name         自动下载模型站预览与简介
// @namespace    http://tampermonkey.net/
// @version      1.1.1
// @description  为模之屋作品保存项目文件夹。也可下载 BowlRoll 和 BOOTH 的简介及预览。
// @author       SMatsuri
// @match        *://*.aplaybox.com/details/model/*
// @match        *://*.bowlroll.net/file/*
// @match        *://*.booth.pm/*
// @run-at       document-start
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_info
// @grant        unsafeWindow
// @connect      aplaybox.com
// @connect      bowlroll.net
// ==/UserScript==

(function () {
    'use strict';

    // 创建下载按钮
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'downloadBtn';

    // 添加样式，使按钮位于页面右下角
    const style = document.createElement('style');
    style.innerHTML = `
        #downloadBtn {
            position: fixed;
            bottom: 20px;
            right: 20px;
            padding: 10px 20px;
            background-color: #4CAF50;
            color: white;
            border: none;
            border-radius: 5px;
            cursor: pointer;
            font-size: 14px;
            z-index: 10000;
        }
        #downloadBtn:hover {
            background-color: #45a049;
        }
        #kaguraAplayboxFolderHint {
            position: fixed;
            bottom: 68px;
            right: 20px;
            width: 260px;
            max-width: calc(100vw - 40px);
            box-sizing: border-box;
            margin: 0;
            padding: 8px 12px;
            border: 1px solid #dadce0;
            border-radius: 6px;
            background: #fff;
            color: #202124;
            font: 13px/1.5 system-ui, sans-serif;
            z-index: 10000;
        }
    `;
    // 当前网站类型
    const currentSite = window.location.hostname.includes('aplaybox.com') ? 'aplaybox' :
                        window.location.hostname.includes('bowlroll.net') ? 'bowlroll' : 
                        window.location.hostname.includes('booth.pm') ? 'booth' : 'unknown';
    const buttonLabel = currentSite === 'aplaybox' ? '保存项目文件夹' : '下载图片和简介';
    button.innerText = buttonLabel;
    function mountButton() {
        document.head.appendChild(style);
        document.body.appendChild(button);
        if (currentSite === 'aplaybox' && typeof window.showDirectoryPicker === 'function') {
            const hint = document.createElement('p');
            hint.id = 'kaguraAplayboxFolderHint';
            hint.textContent = '请选择作者目录，或「下载」里的自建子文件夹。整个「下载」目录、桌面等系统目录受浏览器保护。';
            button.setAttribute('aria-describedby', hint.id);
            document.body.appendChild(hint);
        }
    }
    if (document.body) mountButton();
    else document.addEventListener('DOMContentLoaded', mountButton, { once: true });

    // 保存工作详情
    let Details = null;

    // 提取 URL 中的数字 ID，例如 https://bowlroll.net/file/326016 提取为 326016
    function extractIdFromUrl(url) {
        const match = url.match(/\/file\/(\d+)/); // 匹配 URL 中的文件 ID
        return match ? match[1] : 'No_ID'; // 如果匹配成功，则返回文件 ID，否则返回 "No_ID"
    }

    let currentId = null;

    // 获取当前页面的数字 ID
    if (currentSite === 'bowlroll' || currentSite === 'booth'){
        currentId = extractIdFromUrl(window.location.href);
    }

    if (currentSite === 'aplaybox') {
        const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
        const xhr = page.XMLHttpRequest?.prototype ?? XMLHttpRequest.prototype;
        const originalOpen = xhr.open;
        xhr.open = function(method, url) {
            if (String(url).includes('/getWorkDetails')) {
                this.addEventListener('load', function() {
                    try {
                        const response = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
                        if (response?.status === 'success' && response.code === 200) {
                            Details = response.data?.result?.data;
                        }
                    } catch (error) {
                        console.error('解析模之屋详情失败', error);
                    }
                });
            }
            return originalOpen.apply(this, arguments);
        };
    }

    // 按钮点击事件处理
    button.addEventListener('click', async function() {
        if (currentSite === 'aplaybox') {
            if (button.disabled) return;
            button.disabled = true;
            button.innerText = '正在准备项目文件夹…';
            button.title = '';
            try {
                const savedFolder = await handleAplaybox();
                button.innerText = savedFolder ? '项目文件夹已保存' : buttonLabel;
                button.title = savedFolder ?? '';
            } catch (error) {
                button.innerText = buttonLabel;
                alert(`保存失败：${error.message}`);
            } finally {
                button.disabled = false;
            }
        } else if (currentSite === 'bowlroll') {
            handleBowlroll();
        } else if (currentSite === 'booth') {
            handleBooth();
        } else {
            alert('当前网站不受支持。');
        }
    });

    async function handleAplaybox() {
        const pageUrl = new URL(window.location.href);
        const uuid = pageUrl.pathname.match(/^\/details\/model\/([a-z0-9]+)\/?$/i)?.[1];
        if (!uuid) throw new Error('请打开模之屋作品详情页。');
        const workUrl = `${pageUrl.origin}/details/model/${uuid}`;
        let root;
        if (typeof window.showDirectoryPicker === 'function') {
            // A directory picker must open directly from the click, before fetching files.
            try {
                root = await window.showDirectoryPicker({ id: 'kagura-aplaybox', mode: 'readwrite', startIn: 'downloads' });
            } catch (error) {
                if (error.name === 'AbortError') return;
                throw error;
            }
        } else if (typeof GM_info === 'undefined' || GM_info.downloadMode !== 'browser') {
            throw new Error('请使用支持选择文件夹的浏览器，或在 Tampermonkey 中启用浏览器 API 下载模式。');
        }

        const work = Details?.work_uuid === uuid ? Details : await fetchAplayboxWork(uuid);
        const folder = projectFolderName(work.work_name, uuid);
        const files = await prepareAplayboxFiles(work, workUrl);
        if (root) {
            const save = () => writeProjectFolder(root, folder, uuid, files);
            return navigator.locks ? navigator.locks.request('kagura-aplaybox-folder', save) : save();
        }
        for (const [name, blob] of files) await saveAplayboxDownload(`${folder}/${name}`, blob);
        return folder;
    }

    async function fetchAplayboxWork(uuid) {
        const response = await requestAplaybox('https://api.aplaybox.com/api/web/v1/work/getWorkDetails', {
            method: 'POST',
            responseType: 'json',
            headers: { 'Content-Type': 'application/json', language: 'cn' },
            data: JSON.stringify({ work_uuid: uuid, work_type_id: 1, is_login: 0, user_uid: '' }),
        });
        const work = response?.data?.result?.data;
        if (response?.status !== 'success' || response.code !== 200 || work?.work_uuid !== uuid) {
            throw new Error('模之屋没有返回当前作品的详情。');
        }
        return work;
    }

    function requestAplaybox(url, options) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                timeout: 30000,
                anonymous: true,
                ...options,
                url,
                onload: (result) => {
                    if (result.status === 200) resolve(result.response);
                    else reject(new Error(`模之屋请求返回 HTTP ${result.status}`));
                },
                onerror: () => reject(new Error('连接模之屋失败。')),
                ontimeout: () => reject(new Error('连接模之屋超时。')),
            });
        });
    }

    function fitFolderName(name, suffix = '') {
        const limit = 80;
        const stem = name.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/, '');
        return stem + suffix;
    }

    function projectFolderName(title, uuid) {
        let name = title?.trim().replace(/\s*[<>:"/\\|?*\u0000-\u001f]+\s*/g, '-').replace(/】\s+/g, '】').replace(/[. ]+$/, '') || '未命名作品';
        if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(name)) {
            name = `_${name}`;
        }
        return fitFolderName(name, name.length > 80 ? ` [${uuid}]` : '');
    }

    async function prepareAplayboxFiles(work, workUrl) {
        const intro = (work.introduction ?? '').replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
            .replace(/\r\n|\r|\n/g, '\r\n');
        const readme = `Aplaybox\r\n\r\n${intro}\r\n\r\n作品页 ${workUrl}\r\n`;
        const urlByIndex = [work.cover, ...(work.preview_images ?? [])];
        const seen = new Set();
        const previews = [];
        for (const [index, url] of urlByIndex.entries()) {
            if (!url || seen.has(url)) continue;
            seen.add(url);
            previews.push(fetchAplayboxPreview(url, index, workUrl));
        }
        return [
            ['metadata.json', new Blob([JSON.stringify(work, null, 2)], { type: 'application/json' })],
            ['readme.txt', new Blob([readme], { type: 'text/plain' })],
            ...await Promise.all(previews),
        ];
    }

    async function fetchAplayboxPreview(url, index, workUrl) {
        const source = new URL(url, workUrl);
        if (source.protocol !== 'https:' || !source.hostname.endsWith('.aplaybox.com')) {
            throw new Error(`无法保存预览 ${index}，图片地址不是模之屋 HTTPS 地址。`);
        }
        const blob = await requestAplaybox(source.href, { responseType: 'blob', headers: { Referer: workUrl } });
        const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
        const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        const ascii = String.fromCharCode(...bytes);
        let extension;
        if (hex.startsWith('ffd8ff')) extension = 'jpg';
        else if (hex.startsWith('89504e470d0a1a0a')) extension = 'png';
        else if (/^GIF8[79]a/.test(ascii)) extension = 'gif';
        else if (ascii.startsWith('RIFF') && ascii.endsWith('WEBP')) extension = 'webp';
        else throw new Error(`无法保存预览 ${index}，图片格式无法识别。`);
        return [`preview${index}.${extension}`, blob];
    }

    async function writeProjectFolder(root, base, uuid, files) {
        const existing = new Set();
        for await (const name of root.keys()) existing.add(name.toLowerCase());
        let folderName = base;
        for (let count = 1; existing.has(folderName.toLowerCase()); count += 1) {
            const suffix = count === 1 ? ` [${uuid}]` : ` [${uuid}] (${count})`;
            folderName = fitFolderName(base, suffix);
        }
        const folder = await root.getDirectoryHandle(folderName, { create: true });
        for (const [name, blob] of files) {
            const file = await folder.getFileHandle(name, { create: true });
            const writable = await file.createWritable();
            await writable.write(blob);
            await writable.close();
        }
        return folderName;
    }

    async function saveAplayboxDownload(name, blob) {
        const url = URL.createObjectURL(blob);
        try {
            await new Promise((resolve, reject) => {
                GM_download({
                    url,
                    name,
                    saveAs: false,
                    conflictAction: 'uniquify',
                    onload: resolve,
                    onerror: (error) => reject(new Error(`下载 ${name} 失败（${error?.error ?? '未知错误'}）`)),
                    ontimeout: () => reject(new Error(`下载 ${name} 超时。`)),
                });
            });
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    // 处理 BowlRoll 的下载
    function handleBowlroll() {
        // 提取 meta 标签中的信息
        const title = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || 'No Title';
        const description = document.querySelector('meta[name="description"]')?.getAttribute('content') ||
                            document.querySelector('meta[property="og:description"]')?.getAttribute('content') || 'No Description';
        const imageUrl = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';

        const workName = sanitizeFileName(title);

        // 下载并合并文件
        downloadBowlrolldata(workName, description);

        downloadImage(imageUrl, workName + '/preview0.jpg');
    }

    // 使用 GM_xmlhttpRequest 代替 GM_download 来获取 JSON/二进制内容并处理
    function downloadBowlrolldata(workName, introduction) {
        // 获取 message 内容
        GM_xmlhttpRequest({
            method: 'GET',
            url: 'https://bowlroll.net/api/file/' + currentId + '/message',
            responseType: 'json', // 我们假设 API 返回的是 JSON 格式
            onload: function(response) {
                if (response.status === 200) {
                    const messageData = response.response; // 获取 message 数据
                    const messageText = decodeUnicode(messageData.message); // 解码 message 字段

                    // 继续获取 tags 内容
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url: 'https://bowlroll.net/api/file/' + currentId + '/tags',
                        responseType: 'json', // 我们假设 API 返回的是 JSON 格式
                        onload: function(response) {
                            if (response.status === 200) {
                                const tagsData = response.response.tags; // 获取 tags 数组
                                const tagsText = extractTags(tagsData); // 提取并解码 tags 的 name 字段

                                // 合并 messageText、tagsText 和 introduction
                                const combinedText = `Bowlroll\n\n${introduction}\n\n---\n\nMessage:\n${messageText}\n\nTags:\n${tagsText}`;

                                // 下载合并后的文件
                                downloadFile(workName + '/readme.txt', combinedText, 'text/plain');
                            } else {
                                console.error('下载 tags 时出错，状态码：', response.status);
                            }
                        },
                        onerror: function(err) {
                            console.error('下载 tags 时发生错误：', err);
                        }
                    });
                } else {
                    console.error('下载 message 时出错，状态码：', response.status);
                }
            },
            onerror: function(err) {
                console.error('下载 message 时发生错误：', err);
            }
        });
    }

    function handleBooth() {
        // 提取标题作为工作名称
        const title = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || 'No Title';
        const workName = sanitizeFileName(title); // 清理标题作为文件夹名
    
        // 提取完整的简介内容，包括所有 <p> 和 <section> 内的文本
        const descriptionElement = document.querySelector('.js-market-item-detail-description');
        let introduction = 'Booth\n\n';

        if (descriptionElement) {
            // 遍历包含介绍内容的 <p>、<section> 及其他相关元素，提取其文本
            const descriptionParts = descriptionElement.querySelectorAll('p, section');
            descriptionParts.forEach(part => {
                introduction += part.innerText.trim() + '\n\n'; // 每个部分用换行符分隔
            });
        } else {
            introduction = 'No Description Available';
        }

        const descriptionElement2 = document.querySelector('.my-40');

        if (descriptionElement) {
            // 遍历包含介绍内容的 <p>、<section> 及其他相关元素，提取其文本
            const descriptionParts = descriptionElement2.querySelectorAll('p, section');
            descriptionParts.forEach(part => {
                introduction += part.innerText.trim() + '\n\n'; // 每个部分用换行符分隔
            });
        } 
    
        // 下载简介
        downloadFile(workName + '/readme.txt', introduction, 'text/plain');

        GM_download({
            url: window.location.href + '.json',
            name: workName + '/metadata.json',
            onerror: function(err) {
                console.error('下载文件时出错：', err);
            },
            ontimeout: function() {
                console.error('下载文件超时');
            },
            onprogress: function(progress) {
                console.log('下载进度：', progress);
            }
        });
    
        // 创建一个 Set 用于存储已下载的图片 URL
        const downloadedImages = new Set();

        // 提取图片链接并下载
        const images = document.querySelectorAll('.market-item-detail-item-image'); // 获取所有图片元素
        images.forEach((imgElement, index) => {
            const imageUrl = imgElement.getAttribute('data-origin'); // 获取原始图片链接

            // 检查图片 URL 是否已经下载过，避免重复下载
            if (imageUrl && !downloadedImages.has(imageUrl)) {
                downloadedImages.add(imageUrl); // 添加到已下载集合中
                downloadImage(imageUrl, `${workName}/preview${index + 1}.jpg`); // 下载图片
            }
        });
    }

    // 提取并解码 tags 中的 name 字段
    function extractTags(tags) {
        return tags.map(tag => decodeUnicode(tag.name)).join(', ');
    }

    // 解码 Unicode 字符
    function decodeUnicode(str) {
        return unescape(str.replace(/\\u/g, '%u'));
    }

    // 函数：清理文件名中的非法字符
    function sanitizeFileName(fileName) {
        // 移除不允许出现在文件名中的字符，替换为下划线
        return fileName.replace(/[\/\\?%*:|"<>。. ]/g, '_');
    }

    // 使用 GM_download 下载文件
    function downloadFile(filename, content, type) {
        const blob = new Blob([content], { type });
        const url = URL.createObjectURL(blob);

        // 使用 GM_download 进行下载
        GM_download({
            url: url,
            name: filename,
            onerror: function(err) {
                console.error('下载文件时出错：', err);
                console.error(`文件名: ${filename}`);
                console.error(`URL: ${url}`);
            },
            ontimeout: function() {
                console.error('下载文件超时');
            },
            onprogress: function(progress) {
                console.log('下载进度：', progress);
            }
        });
    }

    // 下载图片的函数
    function downloadImage(url, filename) {
        GM_download({
            url: url,
            name: filename,
            onerror: function(err) {
                console.error('下载图片时出错：', err);
            },
            ontimeout: function() {
                console.error('下载图片超时');
            },
            onprogress: function(progress) {
                console.log('下载进度：', progress);
            }
        });
    }

})();
