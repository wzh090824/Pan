import assert from 'node:assert/strict';
import { shouldShowFileLandingPage } from '../functions/file/fileTools.js';
import { createFileLandingPageResponse } from '../functions/file/downloadPage.js';

describe('file download page', () => {
    it('keeps image, video and audio formats as direct links and shows other files as a page', () => {
        const request = new Request('https://pan.test/file/file');
        const shouldShow = (fileName, fileType) => shouldShowFileLandingPage({ request, fileName, fileType });

        assert.equal(shouldShow('photo.png', 'image/png'), false);
        assert.equal(shouldShow('movie.mp4', 'video/mp4'), false);
        assert.equal(shouldShow('song.mp3', 'audio/mpeg'), false);
        assert.equal(shouldShow('recording.wav', 'audio/wav'), false);
        assert.equal(shouldShow('legacy.webp', 'application/octet-stream'), false);
        assert.equal(shouldShow('document.pdf', 'application/pdf'), true);
        assert.equal(shouldShow('installer.exe', 'application/octet-stream'), true);
        assert.equal(shouldShow('vector.svg', 'image/svg+xml'), true);
    });

    it('keeps HEAD, Range, explicit downloads, image transforms, and admin previews on the file response path', () => {
        const request = new Request('https://pan.test/file/archive.zip');
        const base = { fileName: 'archive.zip', fileType: 'application/zip' };
        assert.equal(shouldShowFileLandingPage({ ...base, request }), true);
        assert.equal(shouldShowFileLandingPage({ ...base, request: new Request(request.url, { method: 'HEAD' }) }), false);
        assert.equal(shouldShowFileLandingPage({ ...base, request: new Request(request.url, { headers: { Range: 'bytes=0-1' } }) }), false);
        assert.equal(shouldShowFileLandingPage({ ...base, request, forceDownload: true }), false);
        assert.equal(shouldShowFileLandingPage({ ...base, request, isAdminPreview: true }), false);
        assert.equal(shouldShowFileLandingPage({ ...base, request, imageTransformRequested: true }), false);
    });

    it('escapes metadata and exposes the explicit download URL without embedding remote content', async () => {
        const url = new URL('https://pan.test/file/report%3Cscript%3E.pdf?token=one');
        const response = createFileLandingPageResponse({
            request: new Request(url, { headers: { 'Accept-Language': 'zh-CN' } }),
            url,
            fileName: '<script>alert(1)</script>.pdf',
            fileType: 'application/pdf',
            metadata: { FileSizeBytes: 1536, TimeStamp: 1782800000000 },
        });
        const html = await response.text();

        assert.equal(response.headers.get('Cache-Control'), 'private, no-store, max-age=0');
        assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
        assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;\.pdf/);
        assert.doesNotMatch(html, /<script>alert\(1\)/);
        assert.match(html, /Pan/);
        assert.match(html, /下载文件/);
        assert.match(html, /\/file\/report%3Cscript%3E\.pdf\?token=one&amp;download=1/);
        assert.match(html, /1\.5 KB/);
    });

    it('copies a clean file link while retaining request parameters for the download action', async () => {
        const url = new URL('https://pan.test/file/folder/report.pdf?authCode=private&token=secret&from=admin#section');
        const response = createFileLandingPageResponse({ request: new Request(url), url, fileName: 'report.pdf', fileType: 'application/pdf' });
        const html = await response.text();
        assert.match(html, /id="share-url"[^>]*value="https:\/\/pan\.test\/file\/folder\/report\.pdf"/);
        assert.match(html, /href="\/file\/folder\/report\.pdf\?authCode=private&amp;token=secret&amp;from=admin&amp;download=1"/);
        assert.match(html, /readonly/);
        assert.match(html, /role="status" aria-live="polite"/);
    });

    it('uses a unique CSP nonce and keeps untrusted metadata out of its script', async () => {
        const url = new URL('https://pan.test/file/archive.zip');
        const build = () => createFileLandingPageResponse({
            request: new Request(url), url, fileName: '</script><script>attack()</script>.zip',
            fileType: 'application/zip',
        });
        const first = build();
        const second = build();
        const csp = first.headers.get('Content-Security-Policy');
        const nonce = /script-src 'nonce-([a-f0-9]+)'/.exec(csp)?.[1];
        assert.ok(nonce?.length >= 32);
        assert.notEqual(csp, second.headers.get('Content-Security-Policy'));
        const html = await first.text();
        const script = /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(html);
        assert.equal(script[1], nonce);
        assert.doesNotMatch(script[2], /attack\(\)/);
        assert.equal((html.match(/<script /g) || []).length, 1);
        assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
    });

    it('distinguishes unknown sizes, legacy megabytes and genuine empty files', async () => {
        const url = new URL('https://pan.test/file/archive.zip');
        for (const [metadata, expected] of [
            [{}, 'Unknown'], [{ FileSizeBytes: null, FileSize: '' }, 'Unknown'],
            [{ FileSizeBytes: '', FileSize: '1.5' }, '1.5 MB'],
            [{ FileSizeBytes: -1, FileSize: '2' }, '2 MB'],
            [{ FileSizeBytes: 0, FileSize: '3' }, '0 B'],
            [{ FileSizeBytes: 1536 }, '1.5 KB'],
        ]) {
            const response = createFileLandingPageResponse({ request: new Request(url), url, fileName: 'archive.zip', metadata });
            const html = await response.text();
            assert.ok(html.includes(`<dd>${expected}`), JSON.stringify(metadata));
        }
    });

    it('selects supported languages by preference and quality instead of header position', async () => {
        const url = new URL('https://pan.test/file/archive.zip');
        for (const [language, expected] of [
            ['fr-FR,zh-CN;q=0.9,en;q=0.5', 'zh-CN'],
            ['zh-CN;q=0.2,en;q=1', 'en'],
            ['en;q=0,zh-TW;q=0.8', 'zh-CN'],
            ['zh;q=0,*;q=0.1', 'en'],
        ]) {
            const response = createFileLandingPageResponse({ request: new Request(url, { headers: { 'Accept-Language': language } }), url, fileName: 'archive.zip' });
            assert.match(await response.text(), new RegExp(`<html lang="${expected}">`));
        }
    });

    it('exposes a machine-readable time with an explicit UTC fallback and omits missing dates', async () => {
        const url = new URL('https://pan.test/file/archive.zip');
        const create = metadata => createFileLandingPageResponse({ request: new Request(url), url, fileName: 'archive.zip', metadata });
        assert.doesNotMatch(await create({}).text(), /<time datetime=/);
        for (const timestamp of [1796428800, 1796428800000]) {
            const html = await create({ TimeStamp: timestamp }).text();
            assert.match(html, /<time datetime="2026-12-05T00:00:00\.000Z">/);
            assert.match(html, /id="time-zone">UTC</);
        }
    });
});
