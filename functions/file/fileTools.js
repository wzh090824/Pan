import {
    GENERIC_FILE_TYPES,
    getFileExtension,
    inferFileType,
    normalizeFileType,
    normalizeMimeType,
    resolveFileType,
} from '../utils/mimeTypes.js';

/* ======== 文件读取工具函数 ======== */

// 判断请求域名是否在允许的域名列表中
export function isDomainAllowed(context) {
    const { Referer, securityConfig, url } = context;

    const allowedDomains = securityConfig.access.allowedDomains;

    if (Referer) {
        try {
            const refererUrl = new URL(Referer);
            if (allowedDomains && allowedDomains.trim() !== '') {
                const domains = allowedDomains.split(',');
                domains.push(url.hostname);// 把自身域名加入白名单

                let isAllowed = domains.some(domain => {
                    let domainPattern = new RegExp(`(^|\\.)${domain.replace('.', '\\.')}$`); // Escape dot in domain
                    return domainPattern.test(refererUrl.hostname);
                });

                if (!isAllowed) {
                    return false;
                }
            }
        } catch (e) {
            return false;
        }
    }

    return true;
}

// 判断请求是否来自公开图库页面 (/browse 或 /browse/*)
export function isFromPublicBrowse(Referer, origin) {
    if (!Referer) return false;
    try {
        const refererUrl = new URL(Referer);
        // 检查是否来自同源的 /browse 或 /browse/* 路径
        if (refererUrl.origin === origin) {
            const pathname = refererUrl.pathname;
            if (pathname === '/browse' || pathname.startsWith('/browse/')) {
                return true;
            }
        }
    } catch (e) {
        return false;
    }
    return false;
}

export const FILE_CACHE_CONTROL = {
    // File links are deleted independently of the application version. Force
    // edge revalidation so a removed object cannot stay playable for 30 days.
    PUBLIC: 'public, max-age=0, must-revalidate',
    PRIVATE: 'private, max-age=86400',
    NO_STORE: 'private, no-store, max-age=0',
};

const ACTIVE_CONTENT_TYPES = new Set([
    'application/ecmascript',
    'application/javascript',
    'application/x-javascript',
    'application/xhtml+xml',
    'image/svg+xml',
    'text/ecmascript',
    'text/html',
    'text/javascript',
    'text/xml',
    'application/xml',
]);
const ACTIVE_CONTENT_EXTENSIONS = new Set(['cjs', 'html', 'htm', 'js', 'mjs', 'svg', 'xhtml', 'xml', 'xsl', 'xslt']);

export function shouldShowFileLandingPage({
    request,
    fileName,
    fileType,
    forceDownload = false,
    isAdminPreview = false,
    imageTransformRequested = false,
}) {
    if (request?.method !== 'GET' || request.headers.has('Range') || forceDownload || isAdminPreview || imageTransformRequested) {
        return false;
    }

    const type = normalizeMimeType(resolveFileType(fileName, fileType));
    const extension = getFileExtension(fileName);
    if (ACTIVE_CONTENT_TYPES.has(type) || ACTIVE_CONTENT_EXTENSIONS.has(extension)) {
        return true;
    }

    return !type.startsWith('image/') && !type.startsWith('video/') && !type.startsWith('audio/');
}

// 公共响应头设置函数
export function setCommonHeaders(headers, encodedFileName, fileType, cacheControl = FILE_CACHE_CONTROL.PUBLIC, forceDownload = false) {
    let fileName = String(encodedFileName || 'download');
    try {
        fileName = decodeURIComponent(encodedFileName);
    } catch {
        // Keep the encoded name when it is not a valid URI component.
    }
    // A display name is never a path. Strip control characters from historical
    // metadata too, and encode RFC 8187's attr-char exclusions explicitly.
    fileName = fileName.replace(/\\/g, '/').split('/').pop().replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!fileName || /^\.+$/.test(fileName)) fileName = 'download';
    const wellFormed = fileName.toWellFormed ? fileName.toWellFormed() : fileName;
    const utf8Name = encodeURIComponent(wellFormed).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const asciiName = wellFormed.replace(/[^\x20-\x7e]|["\\%]/g, '_');
    const extension = getFileExtension(fileName);
    let contentType = normalizeFileType(fileType) || normalizeFileType(headers.get('Content-Type')) || 'application/octet-stream';
    if (GENERIC_FILE_TYPES.has(normalizeMimeType(contentType))) {
        const inferredType = inferFileType(fileName);
        if (inferredType.startsWith('audio/') || inferredType.startsWith('video/')) contentType = inferredType;
    }
    const mimeType = normalizeMimeType(contentType);
    const disposition = forceDownload || ACTIVE_CONTENT_TYPES.has(mimeType) || ACTIVE_CONTENT_EXTENSIONS.has(extension)
        ? 'attachment'
        : 'inline';
    headers.set('Content-Disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Accept-Ranges', 'bytes');
    const vary = (headers.get('Vary') || '').split(',').map(value => value.trim()).filter(Boolean);
    if (!vary.includes('*') && !vary.some(value => value.toLowerCase() === 'range')) vary.push('Range');
    headers.set('Vary', vary.join(', '));
    headers.set('X-Content-Type-Options', 'nosniff');

    headers.set('Content-Type', contentType);
    headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified');

    headers.set('Cache-Control', cacheControl || FILE_CACHE_CONTROL.PUBLIC);
}

// 设置Range请求相关头部
export function setRangeHeaders(headers, rangeStart, rangeEnd, totalSize) {
    const contentLength = rangeEnd - rangeStart + 1;
    headers.set('Content-Length', contentLength.toString());
    headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
}

// 处理HEAD请求的公共函数
export function handleHeadRequest(headers, etag = null) {
    const responseHeaders = new Headers();

    // 复制关键头部
    responseHeaders.set('Content-Length', headers.get('Content-Length') || '0');
    responseHeaders.set('Content-Type', headers.get('Content-Type') || 'application/octet-stream');
    responseHeaders.set('Content-Disposition', headers.get('Content-Disposition') || 'inline');
    responseHeaders.set('Access-Control-Allow-Origin', headers.get('Access-Control-Allow-Origin') || '*');
    responseHeaders.set('Accept-Ranges', headers.get('Accept-Ranges') || 'bytes');
    responseHeaders.set('X-Content-Type-Options', headers.get('X-Content-Type-Options') || 'nosniff');
    responseHeaders.set('Cache-Control', headers.get('Cache-Control') || 'public, max-age=2592000');

    if (etag) {
        responseHeaders.set('ETag', etag);
    }

    return new Response(null, {
        status: 200,
        headers: responseHeaders,
    });
}

const UPSTREAM_FILE_REQUEST_HEADERS = [
    'Range',
    'If-Range',
    'If-Match',
    'If-None-Match',
    'If-Modified-Since',
    'If-Unmodified-Since',
];

function buildUpstreamFileRequestHeaders(requestHeaders) {
    const headers = new Headers();

    for (const headerName of UPSTREAM_FILE_REQUEST_HEADERS) {
        const value = requestHeaders.get(headerName);
        if (value !== null) {
            headers.set(headerName, value);
        }
    }

    return headers;
}

export async function getFileContent(request, targetUrl, max_retries = 2) {
    const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers = buildUpstreamFileRequestHeaders(request.headers);
    let retries = 0;
    while (retries <= max_retries) {
        try {
            const response = await fetch(targetUrl, {
                method,
                headers,
            });
            if (response.ok || response.status === 304) {
                return response;
            } else if (response.status === 404) {
                return new Response('Error: File Not Found', { status: 404 });
            } else {
                retries++;
            }
        } catch (error) {
            retries++;
        }
    }
    return null;
}

export function isTgChannel(imgRecord) {
    return imgRecord.metadata?.Channel === 'Telegram' || imgRecord.metadata?.Channel === 'TelegramNew';
}

// 图片可访问性检查
export async function returnWithCheck(context, imgRecord) {
    const { url, securityConfig } = context;
    const whiteListMode = securityConfig.access.whiteListMode;
    const isAdminPreview = context.fileAccess?.isAdminPreview === true;
    const adminAuthorized = context.fileAccess?.adminAuthResult?.authorized === true;
    const response = new Response('success', { status: 200 });

    if (isAdminPreview && !adminAuthorized) {
        return unauthorizedAdminPreviewResponse();
    }

    const record = imgRecord;
    if (record.metadata === null) {
        context.fileAccess.cacheControl = isAdminPreview ? FILE_CACHE_CONTROL.PRIVATE : FILE_CACHE_CONTROL.PUBLIC;
        return response;
    }

    if (isAdminPreview) {
        context.fileAccess.cacheControl = FILE_CACHE_CONTROL.PRIVATE;
        return response;
    }

    context.fileAccess.cacheControl = FILE_CACHE_CONTROL.PUBLIC;

    if (record.metadata.ListType == "White") {
        return response;
    } else if (record.metadata.ListType == "Block") {
        return await returnBlockImg(url);
    } else if (record.metadata.Label == "adult") {
        return await returnBlockImg(url);
    }

    if (whiteListMode) {
        return await returnWhiteListImg(url);
    }

    return response;
}

function unauthorizedAdminPreviewResponse() {
    return new Response('Admin authentication required', {
        status: 401,
        statusText: 'Unauthorized',
        headers: {
            'Content-Type': 'text/plain;charset=UTF-8',
            'Cache-Control': FILE_CACHE_CONTROL.NO_STORE,
        },
    });
}

export async function return404() {
    return new Response('File not found', {
        status: 404,
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': FILE_CACHE_CONTROL.NO_STORE,
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

export async function returnBlockImg() {
    return new Response('File access blocked', {
        status: 403,
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': FILE_CACHE_CONTROL.NO_STORE,
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

export async function returnWhiteListImg() {
    return new Response('File access is restricted', {
        status: 403,
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': FILE_CACHE_CONTROL.NO_STORE,
            'X-Content-Type-Options': 'nosniff',
        },
    });
}
