import assert from 'node:assert/strict';
import { setCommonHeaders } from '../functions/file/fileTools.js';
import { managementFixture } from './helpers/management.js';
import { loadFunction } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';

describe('file names and metadata in HTTP responses', () => {
    it('retains Unicode, literal percent signs and punctuation in standards-compliant filename*', () => {
        const name = "财务 🧾 100% (final)'!.zip";
        const headers = new Headers();
        setCommonHeaders(headers, encodeURIComponent(name), 'application/zip', undefined, true);
        const disposition = headers.get('Content-Disposition');
        assert.match(disposition, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
        const encoded = disposition.split("filename*=UTF-8''")[1];
        assert.equal(decodeURIComponent(encoded), name);
        assert.doesNotMatch(encoded, /[!'()*]/);
        assert.match(headers.get('Access-Control-Expose-Headers'), /Content-Disposition/);
    });

    it('removes stored filename paths and controls and keeps upstream Vary fields', () => {
        const headers = new Headers({ Vary: 'Accept-Encoding, Origin' });
        setCommonHeaders(headers, encodeURIComponent('C:\\folder\\report\r\n.txt'), 'text/plain');
        assert.match(headers.get('Content-Disposition'), /filename="report.txt"/);
        assert.equal(headers.get('Vary'), 'Accept-Encoding, Origin, Range');
        setCommonHeaders(headers, encodeURIComponent('../download.html'), 'text/html');
        assert.match(headers.get('Content-Disposition'), /^attachment;/);
        assert.equal(headers.get('Vary'), 'Accept-Encoding, Origin, Range');
    });

    it('uses safe defaults for unusable historical metadata without invalid response headers', () => {
        const headers = new Headers();
        setCommonHeaders(headers, encodeURIComponent('\0..'), 'text/plain\r\nX-Test: value');
        assert.equal(headers.get('Content-Type'), 'application/octet-stream');
        assert.match(headers.get('Content-Disposition'), /filename="download"/);
        assert.equal(headers.has('X-Test'), false);
        setCommonHeaders(headers, encodeURIComponent('file.txt'), ' Text/Plain ; charset=UTF-8 ');
        assert.equal(headers.get('Content-Type'), 'text/plain; charset=UTF-8');
    });

    it('restores audio and video MIME types for historical generic metadata', () => {
        for (const [name, expected] of [
            ['legacy.mp3', 'audio/mpeg'],
            ['legacy.m4a', 'audio/mp4'],
            ['legacy.wav', 'audio/wav'],
            ['legacy.mp4', 'video/mp4'],
            ['legacy.webm', 'video/webm'],
        ]) {
            const headers = new Headers();
            setCommonHeaders(headers, encodeURIComponent(name), 'application/octet-stream');
            assert.equal(headers.get('Content-Type'), expected);
            assert.match(headers.get('Content-Disposition'), /^inline;/);
        }
        const imageHeaders = new Headers();
        setCommonHeaders(imageHeaders, encodeURIComponent('legacy.jpg'), 'application/octet-stream');
        assert.equal(imageHeaders.get('Content-Type'), 'application/octet-stream');
    });

    it('forces file links to revalidate and clears direct and download cache entries on delete', async () => {
        const headers = new Headers();
        setCommonHeaders(headers, encodeURIComponent('song.mp3'), 'audio/mpeg');
        assert.equal(headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');

        const deleted = [];
        const originalCaches = globalThis.caches;
        globalThis.caches = {
            default: {
                async delete(request) {
                    deleted.push(request.url);
                    return true;
                },
            },
        };
        try {
            const purge = await loadFunction('functions/utils/purgeCache.js', {
                fetchOthersConfig: async () => ({
                    cloudflareApiToken: { CF_ZONE_ID: '', CF_EMAIL: '', CF_API_KEY: '' },
                }),
            });
            await purge.purgeCFCache({}, 'https://pan.test/file/song.mp3');
        } finally {
            globalThis.caches = originalCaches;
        }

        assert.deepEqual(deleted, [
            'https://pan.test/file/song.mp3',
            'https://pan.test/file/song.mp3?download=1',
        ]);
    });

    it('rejects invalid metadata before writes while allowing real Unicode display names', async () => {
        const fixture = await managementFixture();
        const original = { Channel: 'CloudflareR2', FileName: 'original.zip', FileType: 'application/zip' };
        await fixture.seed([{ id: 'original.zip', metadata: original }]);
        const route = await loadFunction('functions/api/manage/metadata/[[path]].js', fixture.mocks);
        const context = body => createContext('https://pan.test/api/manage/metadata/original.zip', {
            method: 'PATCH', body: JSON.stringify(body), env: fixture.env, params: { path: 'original.zip' },
        });
        for (const body of [
            { FileName: '' }, { FileName: '  ' }, { FileName: '..' }, { FileName: 'a/b.txt' },
            { FileName: 'C:\\data.txt' }, { FileName: 'bad\n.txt' }, { FileName: '\ud800.txt' },
            { FileType: 'text/plain\r\nX-Test: injected' }, { FileType: '图片/png' }, { FileType: '' },
            { FileName: 'valid.txt', FileType: 123 }, { FileName: 42, FileType: 'text/plain' },
        ]) {
            const ctx = context(body);
            assert.equal((await route.onRequest(ctx)).status, 400, JSON.stringify(body));
            assert.deepEqual(ctx.backgroundTasks, []);
            assert.deepEqual((await fixture.db.getWithMetadata('original.zip')).metadata, original);
        }
        const ctx = context({ FileName: "财务 🧾 100% (final)'!.zip", FileType: ' Application/ZIP ' });
        const response = await route.onRequest(ctx);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).metadata.FileType, 'application/zip');
        await fixture.readFiles(ctx);
        assert.equal((await fixture.db.getWithMetadata('original.zip')).metadata.FileName, "财务 🧾 100% (final)'!.zip");
    });
});
