// ==UserScript==
// @name         Bilibili 字幕提取器
// @namespace    http://tampermonkey.net/
// @version      1.1
// @description  从 Bilibili 视频中提取 AI 字幕，支持导出为 SRT/TXT 格式
// @author       Claude
// @match        https://www.bilibili.com/video/*
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// ==/UserScript==

(function() {
    'use strict';

    let subtitleData = null;
    let subtitleUrl = null;

    // 拦截 fetch 请求捕获字幕
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        const response = await originalFetch.apply(this, args);
        const url = args[0]?.url || args[0];
        if (typeof url === 'string' && url.includes('aisubtitle.hdslb.com')) {
            subtitleUrl = url;
            try {
                const cloned = response.clone();
                subtitleData = await cloned.json();
                console.log('[字幕提取器] ✓ 已捕获字幕:', subtitleData.body?.length, '条');
                updateButtonState();
            } catch (e) {
                console.error('[字幕提取器] 解析字幕失败:', e);
            }
        }
        return response;
    };

    // 拦截 XMLHttpRequest
    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this._url = url;
        return originalXHROpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function(...args) {
        if (this._url && this._url.includes('aisubtitle.hdslb.com')) {
            subtitleUrl = this._url;
            this.addEventListener('load', function() {
                try {
                    subtitleData = JSON.parse(this.responseText);
                    console.log('[字幕提取器] ✓ 已捕获字幕 (XHR):', subtitleData.body?.length, '条');
                    updateButtonState();
                } catch (e) {
                    console.error('[字幕提取器] 解析字幕失败:', e);
                }
            });
        }
        return originalXHRSend.apply(this, args);
    };

    // 更新按钮状态
    function updateButtonState() {
        const btn = document.getElementById('subtitle-extractor-btn');
        if (btn && subtitleData?.body) {
            btn.innerHTML = `📝 字幕 (${subtitleData.body.length})`;
            btn.style.background = 'linear-gradient(135deg, #52c41a, #389e0d)';
        }
    }

    // 创建浮动按钮
    function createUI() {
        if (document.getElementById('subtitle-extractor-btn')) return;

        const btn = document.createElement('div');
        btn.id = 'subtitle-extractor-btn';
        btn.innerHTML = '📝 字幕';
        btn.style.cssText = `
            position: fixed;
            right: 20px;
            top: 50%;
            transform: translateY(-50%);
            background: linear-gradient(135deg, #00a1d6, #0091c2);
            color: white;
            padding: 12px 16px;
            border-radius: 8px;
            cursor: pointer;
            z-index: 999999;
            font-size: 14px;
            font-weight: bold;
            box-shadow: 0 4px 12px rgba(0,161,214,0.4);
            transition: all 0.3s ease;
            user-select: none;
        `;
        btn.onmouseover = () => btn.style.transform = 'translateY(-50%) scale(1.05)';
        btn.onmouseout = () => btn.style.transform = 'translateY(-50%)';
        btn.onclick = showPanel;
        document.body.appendChild(btn);

        // 如果字幕已加载，更新状态
        if (subtitleData?.body) {
            updateButtonState();
        }
    }

    // 显示操作面板
    function showPanel() {
        let panel = document.getElementById('subtitle-panel');
        if (panel) {
            panel.remove();
            return;
        }

        panel = document.createElement('div');
        panel.id = 'subtitle-panel';

        const hasSubtitle = subtitleData?.body?.length > 0;
        const statusMsg = hasSubtitle
            ? `✓ 已捕获 ${subtitleData.body.length} 条字幕`
            : '⏳ 等待字幕加载...<br><small>请点击播放器的「字幕」按钮并选择语言</small>';

        panel.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:15px;">
                <h3 style="margin:0;color:#00a1d6;font-size:16px;">📝 Bilibili 字幕提取器</h3>
                <span id="close-panel" style="cursor:pointer;font-size:24px;color:#999;line-height:1;">&times;</span>
            </div>
            <div id="subtitle-status" style="margin-bottom:15px;padding:12px;background:${hasSubtitle ? '#f6ffed' : '#fff7e6'};border:1px solid ${hasSubtitle ? '#b7eb8f' : '#ffd591'};border-radius:6px;font-size:13px;">
                ${statusMsg}
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
                <button id="export-srt" class="sub-btn" ${!hasSubtitle ? 'disabled' : ''}>📄 导出 SRT</button>
                <button id="export-txt" class="sub-btn" ${!hasSubtitle ? 'disabled' : ''}>📃 导出 TXT</button>
                <button id="export-json" class="sub-btn" ${!hasSubtitle ? 'disabled' : ''}>📋 导出 JSON</button>
                <button id="copy-text" class="sub-btn" ${!hasSubtitle ? 'disabled' : ''}>📑 复制全文</button>
            </div>
            ${hasSubtitle ? `
            <div id="preview-area" style="margin-top:15px;max-height:150px;overflow-y:auto;font-size:12px;background:#fafafa;padding:10px;border-radius:6px;border:1px solid #eee;">
                <div style="color:#666;margin-bottom:8px;font-weight:bold;">预览 (前5条):</div>
                ${subtitleData.body.slice(0, 5).map((s,i) =>
                    `<div style="margin-bottom:4px;"><span style="color:#999;font-size:10px;">[${formatTime(s.from)}]</span> ${s.content}</div>`
                ).join('')}
                ${subtitleData.body.length > 5 ? '<div style="color:#999;text-align:center;">...</div>' : ''}
            </div>` : ''}
            <style>
                .sub-btn {
                    padding: 10px 12px;
                    border: none;
                    background: #00a1d6;
                    color: white;
                    border-radius: 6px;
                    cursor: pointer;
                    font-size: 13px;
                    transition: all 0.2s;
                    font-weight: 500;
                }
                .sub-btn:hover:not(:disabled) { background: #0091c2; transform: translateY(-1px); }
                .sub-btn:disabled { background: #d9d9d9; cursor: not-allowed; color: #999; }
                #subtitle-panel::-webkit-scrollbar { width: 6px; }
                #subtitle-panel::-webkit-scrollbar-thumb { background: #ddd; border-radius: 3px; }
            </style>
        `;
        panel.style.cssText = `
            position: fixed;
            right: 100px;
            top: 50%;
            transform: translateY(-50%);
            background: white;
            padding: 20px;
            border-radius: 12px;
            z-index: 999999;
            width: 320px;
            box-shadow: 0 8px 32px rgba(0,0,0,0.15);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
        `;

        document.body.appendChild(panel);

        document.getElementById('close-panel').onclick = () => panel.remove();
        document.getElementById('export-srt').onclick = () => exportSubtitle('srt');
        document.getElementById('export-txt').onclick = () => exportSubtitle('txt');
        document.getElementById('export-json').onclick = () => exportSubtitle('json');
        document.getElementById('copy-text').onclick = copyFullText;
    }

    // 格式化时间显示
    function formatTime(seconds) {
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60);
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    // SRT 时间格式
    function formatSRTTime(seconds) {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        const ms = Math.round((seconds % 1) * 1000);
        return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
    }

    function pad(num, len = 2) {
        return String(num).padStart(len, '0');
    }

    // 获取视频标题
    function getVideoTitle() {
        const title = document.querySelector('h1.video-title')?.textContent
            || document.querySelector('.video-title')?.textContent
            || document.title.replace(/_哔哩哔哩.*/, '');
        return title.replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80);
    }

    // 导出字幕
    function exportSubtitle(format) {
        if (!subtitleData?.body?.length) {
            showToast('❌ 暂无字幕数据');
            return;
        }

        let content, filename, mimeType;
        const title = getVideoTitle();

        switch (format) {
            case 'srt':
                content = subtitleData.body.map((s, i) =>
                    `${i + 1}\n${formatSRTTime(s.from)} --> ${formatSRTTime(s.to)}\n${s.content}\n`
                ).join('\n');
                filename = `${title}.srt`;
                mimeType = 'text/plain;charset=utf-8';
                break;
            case 'txt':
                content = subtitleData.body.map(s => s.content).join('\n');
                filename = `${title}.txt`;
                mimeType = 'text/plain;charset=utf-8';
                break;
            case 'json':
                content = JSON.stringify(subtitleData, null, 2);
                filename = `${title}.json`;
                mimeType = 'application/json;charset=utf-8';
                break;
        }

        downloadFile(content, filename, mimeType);
        showToast(`✓ 已导出 ${format.toUpperCase()} (${subtitleData.body.length} 条)`);
    }

    // 复制全文
    function copyFullText() {
        if (!subtitleData?.body?.length) {
            showToast('❌ 暂无字幕数据');
            return;
        }
        const text = subtitleData.body.map(s => s.content).join('\n');

        if (typeof GM_setClipboard === 'function') {
            GM_setClipboard(text, 'text');
            showToast('✓ 已复制到剪贴板');
        } else {
            navigator.clipboard.writeText(text).then(() => {
                showToast('✓ 已复制到剪贴板');
            }).catch(() => {
                // 降级方案
                const textarea = document.createElement('textarea');
                textarea.value = text;
                textarea.style.cssText = 'position:fixed;left:-9999px';
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                document.body.removeChild(textarea);
                showToast('✓ 已复制到剪贴板');
            });
        }
    }

    // 下载文件
    function downloadFile(content, filename, mimeType) {
        const BOM = '\uFEFF'; // UTF-8 BOM for Excel compatibility
        const blob = new Blob([BOM + content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // 显示 Toast 通知
    function showToast(msg) {
        let toast = document.getElementById('subtitle-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'subtitle-toast';
            toast.style.cssText = `
                position: fixed;
                bottom: 100px;
                left: 50%;
                transform: translateX(-50%);
                background: rgba(0,0,0,0.8);
                color: white;
                padding: 12px 24px;
                border-radius: 8px;
                z-index: 99999999;
                font-size: 14px;
                transition: opacity 0.3s;
                pointer-events: none;
            `;
            document.body.appendChild(toast);
        }
        toast.textContent = msg;
        toast.style.opacity = '1';
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => toast.style.opacity = '0', 2500);
    }

    // 注册油猴菜单
    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('📄 导出 SRT 字幕', () => exportSubtitle('srt'));
        GM_registerMenuCommand('📃 导出 TXT 字幕', () => exportSubtitle('txt'));
        GM_registerMenuCommand('📑 复制全部字幕', copyFullText);
    }

    // 初始化
    function init() {
        createUI();
        // 监听 SPA 页面切换
        let lastUrl = location.href;
        new MutationObserver(() => {
            if (location.href !== lastUrl) {
                lastUrl = location.href;
                subtitleData = null;
                subtitleUrl = null;
                setTimeout(createUI, 500);
            }
        }).observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
