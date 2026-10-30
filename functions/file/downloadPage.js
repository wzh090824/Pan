import { getFileExtension, normalizeMimeType, resolveFileType } from '../utils/mimeTypes.js';

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
}

function nonnegativeNumber(value) {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
}

function getFileSizeBytes(metadata) {
    const bytes = nonnegativeNumber(metadata.FileSizeBytes);
    if (bytes !== null) return bytes;
    const megabytes = nonnegativeNumber(metadata.FileSize);
    return megabytes !== null && Number.isFinite(megabytes * 1024 * 1024) ? megabytes * 1024 * 1024 : null;
}

function formatFileSize(bytes, locale) {
    if (bytes === null) return locale === 'zh-CN' ? '未知' : 'Unknown';
    const units = locale === 'zh-CN' ? ['字节', 'KB', 'MB', 'GB', 'TB'] : ['B', 'KB', 'MB', 'GB', 'TB'];
    if (bytes < 1024) return `${Math.floor(bytes)} ${units[0]}`;
    const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(bytes / 1024 ** exponent)} ${units[exponent]}`;
}

function getLocale(request) {
    const languages = (request.headers.get('Accept-Language') || '').split(',').map((part, index) => {
        const [language, ...parameters] = part.trim().toLowerCase().split(';');
        const quality = parameters.find(parameter => parameter.trim().startsWith('q='));
        return { language, index, quality: quality ? Number(quality.trim().slice(2)) : 1 };
    }).filter(({ quality }) => quality > 0 && quality <= 1)
        .sort((a, b) => b.quality - a.quality || a.index - b.index);
    for (const { language } of languages) {
        if (/^zh(?:-|$)/.test(language)) return 'zh-CN';
        if (/^en(?:-|$)/.test(language)) return 'en';
    }
    return 'en';
}

function getUploadDate(timestamp) {
    const value = nonnegativeNumber(timestamp);
    if (value === null || value === 0) return null;
    const date = new Date(value < 100000000000 ? value * 1000 : value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function fileKind(fileName, fileType, chinese) {
    const extension = getFileExtension(fileName);
    const type = normalizeMimeType(resolveFileType(fileName, fileType));
    let kind = ['文件', 'File'];
    if (type.startsWith('audio/')) kind = ['音频', 'Audio'];
    else if (type.startsWith('image/')) kind = ['图片', 'Image'];
    else if (type.startsWith('video/')) kind = ['视频', 'Video'];
    else if (/^(zip|rar|7z|tar|gz|bz2|xz|tgz|zst)$/.test(extension) || /zip|compressed|archive|x-tar/.test(type)) kind = ['压缩包', 'Archive'];
    else if (/^(exe|msi|msix|dmg|pkg|apk|ipa|deb|rpm|appimage)$/.test(extension)) kind = ['安装包', 'Installer'];
    else if (/^(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|txt|md|csv)$/.test(extension) || type === 'application/pdf') kind = ['文档', 'Document'];
    else if (/^(html?|js|mjs|cjs|css|json|xml|py|sh|ps1|yaml|yml|toml)$/.test(extension)) kind = ['代码文件', 'Code'];
    return kind[chinese ? 0 : 1];
}

// All variable content is read from escaped DOM attributes, never interpolated into JavaScript.
const PAGE_SCRIPT = `(() => {
    const locale = document.documentElement.lang;
    const time = document.querySelector('time[datetime]');
    if (time) {
        try {
            time.textContent = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(time.dateTime));
            document.getElementById('time-zone').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch {}
    }
    const input = document.getElementById('share-url');
    const button = document.getElementById('copy-link');
    const status = document.getElementById('copy-status');
    button.hidden = false;
    input.addEventListener('click', () => input.select());
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(input.value);
            status.textContent = button.dataset.success;
        } catch {
            input.focus();
            input.select();
            status.textContent = button.dataset.fallback;
        } finally {
            button.disabled = false;
        }
    });
})();`;

export function createFileLandingPageResponse({ request, url, fileName, fileType, metadata = {} }) {
    const locale = getLocale(request);
    const chinese = locale === 'zh-CN';
    const text = (zh, en) => chinese ? zh : en;
    const extension = getFileExtension(fileName).slice(0, 12).toUpperCase();
    const kind = fileKind(fileName, fileType, chinese);
    const downloadUrl = new URL(url.href);
    downloadUrl.searchParams.set('download', '1');
    // A share link identifies the file. Do not copy access codes, tokens or admin query parameters.
    const shareUrl = new URL(url.pathname, url.origin).href;
    const bytes = getFileSizeBytes(metadata);
    const size = formatFileSize(bytes, locale);
    const exactBytes = bytes !== null && bytes >= 1024
        ? `${new Intl.NumberFormat(locale).format(Math.floor(bytes))} ${text('字节', 'bytes')}` : '';
    const date = getUploadDate(metadata.TimeStamp);
    const dateRow = date ? `<div class="detail"><dt>${text('上传时间', 'Uploaded')}</dt><dd><time datetime="${date.toISOString()}">${escapeHtml(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date))}</time><small id="time-zone">UTC</small></dd></div>` : '';
    const type = resolveFileType(fileName, fileType);
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), byte => byte.toString(16).padStart(2, '0')).join('');
    const html = `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="theme-color" content="#f2f5f3">
<title>${escapeHtml(fileName)} - Pan</title>
<style>
:root{color-scheme:light;--ground:#f2f5f3;--surface:#fff;--ink:#17211f;--muted:#56655f;--line:#e5eae7;--control:#a5b4ad;--primary:#202a26;--hover:#35463e;--accent:#176b5b;--font:"Segoe UI","PingFang SC","Microsoft YaHei",Arial,sans-serif;font-family:var(--font);color:var(--ink);background:var(--ground);font-synthesis:none;text-rendering:optimizeLegibility}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;font-size:14px;line-height:1.5}
a{color:inherit}button,input{font:inherit}button{cursor:pointer}[hidden]{display:none!important}
.shell{width:min(100% - 48px,960px);margin:auto}
header{min-height:88px;display:flex;align-items:center;justify-content:space-between;gap:24px}
.brand{display:inline-flex;align-items:center;gap:10px;text-decoration:none;font-size:20px;font-weight:600}
.brand svg{width:30px;height:34px;color:var(--accent)}
.home{min-height:44px;display:flex;align-items:center;text-underline-offset:4px;color:var(--muted)}
main{padding:32px 0 56px}
.file-heading{display:flex;gap:18px;align-items:center;margin-bottom:32px;min-width:0}
.file-mark{width:42px;height:52px;flex:none;color:var(--muted)}
.identity{min-width:0}.kind{margin:0 0 6px;color:var(--muted)}
h1{font-size:26px;line-height:1.35;font-weight:600;margin:0;overflow-wrap:anywhere}
.sheet{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:32px;display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:40px;align-items:start}
/* 960px canvas = 64px padding + 574px details + 40px gap + 280px actions + 2px border. */
h2{font-size:16px;font-weight:600;margin:0 0 16px}
dl{margin:0}.detail{display:grid;grid-template-columns:92px minmax(0,1fr);gap:16px;padding:14px 0;border-bottom:1px solid var(--line)}
.detail:first-child{padding-top:0}.detail:last-child{border:0;padding-bottom:0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}dd small{display:block;color:var(--muted);font-size:12px;margin-top:3px}
.actions{min-width:0}.actions p{margin:0 0 20px;color:var(--muted)}
.download{min-height:48px;display:flex;align-items:center;justify-content:center;gap:10px;width:100%;border-radius:6px;background:var(--primary);color:#fff;text-decoration:none;font-weight:600}
.download svg{width:18px;height:18px}.download:hover{background:var(--hover)}
.share{margin-top:28px}label{display:block;margin-bottom:8px;font-weight:600}
.link-control{display:flex;width:100%;border:1px solid var(--control);border-radius:6px;overflow:hidden}
input{width:100%;min-width:0;min-height:44px;border:0;background:var(--surface);color:var(--ink);padding:10px 12px;border-radius:0}
button{min-height:44px;flex:none;padding:0 14px;color:var(--ink);background:var(--ground);border:0;border-left:1px solid var(--control)}
button:hover{background:var(--line)}button:disabled{cursor:wait}
#copy-status{min-height:21px;font-size:12px;margin:8px 0 0;color:var(--muted)}
:focus-visible{outline:2px solid var(--accent);outline-offset:4px}input:focus-visible{outline-offset:-3px}.link-control button:focus-visible{outline-offset:-3px}
footer{display:flex;justify-content:space-between;gap:24px;padding:0 0 24px;color:var(--muted);font-size:12px}
@media(max-width:800px){.sheet{grid-template-columns:minmax(0,1fr) 248px;gap:24px;padding:24px}.detail{grid-template-columns:76px minmax(0,1fr);gap:12px}}
@media(max-width:600px){.shell{width:calc(100% - 32px)}header{min-height:72px}main{padding:24px 0 32px}.file-heading{gap:12px;margin-bottom:24px;align-items:flex-start}h1{font-size:22px}.sheet{display:flex;flex-direction:column;padding:20px;gap:28px}.actions,.details{width:100%}.actions{order:-1}.actions p{margin-bottom:16px}.share{margin-top:24px}.detail{grid-template-columns:84px minmax(0,1fr)}footer{flex-wrap:wrap;gap:8px}}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--ground:#141414;--surface:#1e1e1e;--ink:#f2f2f2;--muted:#b6b6b6;--line:#333;--control:#6f6f6f;--primary:#eee;--hover:#d4d4d4;--accent:#83cbb0}.download{color:#161616}}
</style>
</head>
<body>
<div class="shell">
<header><a class="brand" href="/" aria-label="${text('Pan 首页', 'Pan home')}"><svg viewBox="0 0 32 36" fill="none" aria-hidden="true"><path d="M7 2h12l7 7v25H7z" stroke="currentColor" stroke-width="2"/><path d="M19 2v8h7M12 19h9M12 25h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span>Pan</span></a><a class="home" href="/">${text('进入云盘', 'Open drive')}</a></header>
<main>
<div class="file-heading"><svg class="file-mark" viewBox="0 0 42 52" fill="none" aria-hidden="true"><path d="M5 1h21l11 11v38H5z" stroke="currentColor" stroke-width="1.5"/><path d="M26 1v12h11M13 27h16M13 34h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><div class="identity"><p class="kind">${escapeHtml(kind)}</p><h1>${escapeHtml(fileName)}</h1></div></div>
<div class="sheet">
<section class="details" aria-labelledby="details-title"><h2 id="details-title">${text('文件信息', 'File details')}</h2><dl>
<div class="detail"><dt>${text('大小', 'Size')}</dt><dd>${escapeHtml(size)}${exactBytes ? `<small>${escapeHtml(exactBytes)}</small>` : ''}</dd></div>
<div class="detail"><dt>${text('文件类型', 'File type')}</dt><dd>${escapeHtml(extension ? `${extension} · ${kind}` : kind)}<small>${escapeHtml(type)}</small></dd></div>
${dateRow}
</dl></section>
<section class="actions" aria-labelledby="download-title"><h2 id="download-title">${text('下载文件', 'Download file')}</h2><p>${text('将原文件保存到你的设备。', 'Save the original file to your device.')}</p>
<a class="download" href="${escapeHtml(downloadUrl.pathname + downloadUrl.search)}" download="${escapeHtml(fileName)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" stroke-linecap="round" stroke-linejoin="round"/></svg>${text('下载文件', 'Download file')}</a>
<div class="share"><label for="share-url">${text('分享链接', 'Share link')}</label><div class="link-control"><input id="share-url" type="text" readonly value="${escapeHtml(shareUrl)}" spellcheck="false" aria-describedby="copy-status"><button id="copy-link" type="button" hidden data-success="${text('链接已复制', 'Link copied')}" data-fallback="${text('链接已选中，请手动复制。', 'Link selected. Copy it manually.')}">${text('复制', 'Copy')}</button></div><p id="copy-status" role="status" aria-live="polite"></p></div>
</section>
</div>
</main>
<footer><span>Pan · ${text('文件云盘', 'File storage')}</span><span>${text('原文件下载 · 保留原始文件名', 'Original file · Original filename')}</span></footer>
</div>
<script nonce="${nonce}">${PAGE_SCRIPT}</script>
</body>
</html>`;

    return new Response(html, {
        status: 200,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'private, no-store, max-age=0',
            'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
        },
    });
}
