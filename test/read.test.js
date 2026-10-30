import assert from 'node:assert/strict';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';
import * as fileTools from '../functions/file/fileTools.js';
import * as imageTransform from '../functions/file/imageTransform.js';
import * as downloadPage from '../functions/file/downloadPage.js';
import * as adaptive from '../functions/random/adaptive.js';
import { LocalR2Storage } from '../deploy/server/r2Storage.js';
import * as sessionConfig from '../functions/utils/auth/sessionConfig.js';

describe('read and list files', () => {
    let db, mocks;

    beforeEach(() => {
        db = memoryDatabase();
        mocks = { getDatabase: () => db, checkDatabaseConfig: () => ({ usingD1: false }) };
    });

    function context(url) { return createContext(url); }

    it('preserves strict list filtering, OR selection, and generic historical metadata', async () => {
        const index = await loadFunction('functions/utils/indexManager.js', mocks);
        const files = [
            { id: 'a.png', metadata: { FileType: 'image/png' } },
            { id: 'b.mp4', metadata: { FileType: 'video/mp4' } },
            { id: 'c.bin', metadata: { FileType: 'application/x-image' } },
            { id: 'old.png', metadata: { FileType: 'application/octet-stream' } },
        ];
        await db.put('manage@index@meta', JSON.stringify({ chunkCount: 1, totalCount: files.length }));
        await db.put('manage@index_0', JSON.stringify(files));
        const ctx = context('https://test/api/manage/list');
        const images = await index.readIndex(ctx, { count: -1, fileType: ['image'] });
        assert.equal(images.success, true);
        assert.deepEqual(images.files.map(file => file.id), ['a.png']);
        const mixed = await index.readIndex(ctx, { count: -1, fileType: ['image', 'video'] });
        assert.deepEqual(mixed.files.map(file => file.id), ['a.png', 'b.mp4']);
        const other = await index.readIndex(ctx, { count: -1, fileType: ['other'] });
        assert.deepEqual(other.files.map(file => file.id), ['c.bin', 'old.png']);
        assert.equal((await index.readIndex(ctx, { count: -1, fileType: ['bogus'] })).files.length, 0);
    });

    it('keeps directory pagination, recursion and totals consistent through the management API', async () => {
        const fixture = await managementFixture();
        await fixture.seed([
            ['album/a.png', 'album/'], ['album/b.png', 'album/'], ['album/sub/c.png', 'album/sub/'], ['albumish/d.png', 'albumish/'],
        ].map(([id, Directory]) => ({ id, metadata: { Channel: 'CloudflareR2', Directory, FileName: id, FileType: 'image/png' } })));
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const list = async query => {
            const response = await route.onRequest(createContext(`https://test/api/manage/list?${query}`, { env: fixture.env }));
            assert.equal(response.status, 200);
            return response.json();
        };
        const page = await list('dir=album&start=1&count=1');
        assert.equal(page.isIndexedResponse, true);
        assert.deepEqual(page.files.map(file => file.name), ['album/b.png']);
        assert.deepEqual(page.directories, ['album/sub']);
        assert.equal(page.totalCount, 3);
        assert.equal(page.directFileCount, 2);
        assert.equal(page.returnedCount, 1);
        const recursive = await list('dir=album&count=-1&recursive=true');
        assert.deepEqual(recursive.files.map(file => file.name), ['album/a.png', 'album/b.png', 'album/sub/c.png']);
        assert.equal((await list('dir=album&count=-1&sum=true')).sum, 3);
        assert.deepEqual((await list('dir=album&search=B.PNG')).files.map(file => file.name), ['album/b.png']);
    });

    it('returns explicit errors for malformed IDs and missing records without reading storage', async () => {
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        for (const [path, status] of [['%', 400], ['missing.png', 404]]) {
            const ctx = createContext('https://test/file/missing.png', {
                params: { path }, env: { img_r2: { get: () => assert.fail('should not read storage') } },
            });
            assert.equal((await route.onRequest(ctx)).status, status);
        }
    });

    for (const failure of ['invalid JSON', 'database read failure']) {
        it(`does not expose whitelist-protected files when security configuration has ${failure}`, async () => {
            const security = await loadFunction('functions/api/manage/sysConfig/security.js', { ...mocks, ...sessionConfig });
            const config = await loadFunction('functions/utils/sysConfig.js', { ...mocks, getSecurityConfig: security.getSecurityConfig });
            const route = await loadFunction('functions/file/[[path]].js', {
                ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
                fetchSecurityConfig: config.fetchSecurityConfig,
            });
            await db.put('private.png', '', { metadata: { Channel: 'CloudflareR2', FileType: 'image/png' } });
            if (failure === 'invalid JSON') {
                await db.put('manage@sysConfig@security', '{private-config-details');
            } else {
                db.get = async () => { throw new Error('private-database-details'); };
            }
            const originalConsoleError = console.error;
            console.error = () => {};
            try {
                for (const method of ['GET', 'HEAD']) {
                    const response = await route.onRequest(createContext('https://test/file/private.png?download=1', {
                        method, params: { path: 'private.png' }, env: {
                            WhiteList_Mode: 'true',
                            img_r2: { get: () => assert.fail('must not read stored bytes without security configuration') },
                        },
                    }));
                    assert.equal(response.status, 503);
                    assert.equal(response.headers.get('Cache-Control'), fileTools.FILE_CACHE_CONTROL.NO_STORE);
                    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
                    assert.equal(await response.text(), 'Security config unavailable');
                }
            } finally {
                console.error = originalConsoleError;
            }
        });
    }

    it('keeps external files as redirects when no image transformation is requested', async () => {
        await db.put('external.png', '', { metadata: { Channel: 'External', ExternalLink: 'https://storage.invalid/photo.png' } });
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        const response = await route.onRequest(createContext('https://test/file/external.png', { params: { path: 'external.png' } }));
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('Location'), 'https://storage.invalid/photo.png');
    });

    it('proxies external files when a download response is requested', async () => {
        await db.put('external.html', '', { metadata: {
            Channel: 'External', ExternalLink: 'https://storage.invalid/page.html', FileName: 'page.html', FileType: 'text/html',
        } });
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        }, {
            fetch: async () => new Response('<h1>stored</h1>', { headers: { 'Content-Type': 'text/html' } }),
        });
        const response = await route.onRequest(createContext('https://test/file/external.html?download=1', {
            params: { path: 'external.html' },
        }));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Content-Disposition').startsWith('attachment;'), true);
        assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
        assert.equal(await response.text(), '<h1>stored</h1>');
    });

    it('forwards HEAD and range validators for downloads from external storage', async () => {
        await db.put('archive.zip', '', { metadata: {
            Channel: 'External', ExternalLink: 'https://storage.invalid/archive.zip', FileName: 'archive.zip', FileType: 'application/zip',
        } });
        const upstreamRequests = [];
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        }, {
            fetch: async (url, options) => {
                upstreamRequests.push(options);
                return options.method === 'HEAD'
                    ? new Response(null, { headers: { 'Content-Length': '8', ETag: '"file-v1"' } })
                    : new Response('gh', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 6-7/8' } });
            },
        });
        const head = await route.onRequest(createContext('https://test/file/archive.zip?download=1', {
            method: 'HEAD', params: { path: 'archive.zip' },
        }));
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('Content-Length'), '8');
        assert.equal(await head.text(), '');
        assert.equal(upstreamRequests[0].method, 'HEAD');

        const partial = await route.onRequest(createContext('https://test/file/archive.zip?download=1', {
            params: { path: 'archive.zip' },
            headers: { Range: 'bytes=6-', 'If-Range': '"file-v1"', Authorization: 'Bearer local-test-token', Cookie: 'local-session=test' },
        }));
        assert.equal(partial.status, 206);
        assert.equal(partial.headers.get('Content-Range'), 'bytes 6-7/8');
        assert.equal(await partial.text(), 'gh');
        assert.equal(upstreamRequests[1].headers.get('Range'), 'bytes=6-');
        assert.equal(upstreamRequests[1].headers.get('If-Range'), '"file-v1"');
        assert.equal(upstreamRequests[1].headers.has('Authorization'), false);
        assert.equal(upstreamRequests[1].headers.has('Cookie'), false);
    });

    it('requires admin authentication for previews and keeps authorized previews private', async () => {
        await db.put('blocked.png', '', { metadata: { Channel: 'CloudflareR2', FileType: 'image/png', ListType: 'Block' } });
        for (const authorized of [false, true]) {
            let reads = 0;
            const route = await loadFunction('functions/file/[[path]].js', {
                ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
                fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
                AUTH_SCOPE: { ADMIN: 'admin' },
                authenticate: async options => {
                    assert.equal(options.authScope, 'admin');
                    assert.equal(options.requiredPermission, 'manage');
                    return { authorized, authType: authorized ? 'admin' : null };
                },
            });
            const ctx = createContext('https://test/file/blocked.png?from=admin', {
                params: { path: 'blocked.png' },
                env: { img_r2: { async get() {
                    reads++;
                    return { body: new Response('image').body, writeHttpMetadata() {} };
                } } },
            });
            const response = await route.onRequest(ctx);
            assert.equal(response.status, authorized ? 200 : 401);
            assert.equal(reads, authorized ? 1 : 0);
            assert.equal(response.headers.get('Cache-Control'), authorized ? fileTools.FILE_CACHE_CONTROL.PRIVATE : fileTools.FILE_CACHE_CONTROL.NO_STORE);
        }
    });

    it('keeps content= working through the random API for records without a known type', async () => {
        const previousCaches = globalThis.caches;
        const route = await loadFunction('functions/random/index.js', {
            ...adaptive,
            fetchOthersConfig: async () => ({ randomImageAPI: { enabled: true, allowedDir: '' } }),
        });
        try {
            globalThis.caches = { default: { match: async () => new Response(JSON.stringify([{ name: 'notes.unknown', FileType: '' }])) } };
            const response = await route.onRequest({ request: new Request('https://test/random?content='), env: {} });
            assert.deepEqual(await response.json(), { url: '/file/notes.unknown' });
            const filtered = await route.onRequest({ request: new Request('https://test/random'), env: {} });
            assert.deepEqual(await filtered.json(), {});
        } finally {
            if (previousCaches === undefined) delete globalThis.caches;
            else globalThis.caches = previousCaches;
        }
    });

    it('preserves GET/HEAD/Range response behavior and Content-Type parameters without historical inference', async () => {
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        for (const [type, expected] of [[' Application/PDF ; name=Photo ', 'application/pdf; name=Photo'], ['application/octet-stream', 'application/octet-stream']]) {
            await db.put('photo.jpg', '', { metadata: { Channel: 'CloudflareR2', FileName: 'photo.jpg', FileType: type } });
            for (const [method, range] of [['GET', false], ['HEAD', false], ['GET', true]]) {
                const ctx = context('https://test/file/photo.jpg');
                ctx.env.img_r2 = {};
                const requestUrl = type.toLowerCase().includes('application/pdf') ? `${ctx.url}?download=1` : ctx.url;
                ctx.request = new Request(requestUrl, { method, headers: range ? { Range: 'bytes=0-1' } : {} });
                ctx.params = { path: 'photo.jpg' };
                ctx.env.img_r2.get = async (id, options) => ({
                    body: new Response(range ? 'so' : 'source').body,
                    size: 6,
                    range: options?.range,
                    writeHttpMetadata(headers) { headers.set('Content-Type', 'application/octet-stream'); },
                });
                const response = await route.onRequest(ctx);
                assert.equal(response.status, range ? 206 : 200);
                assert.equal(response.headers.get('Content-Type'), expected);
                assert.equal(await response.text(), method === 'HEAD' ? '' : range ? 'so' : 'source');
                if (range) assert.equal(response.headers.get('Content-Range'), 'bytes 0-1/6');
            }
        }
    });

    it('serves R2 downloads with accurate lengths, suffix and open ranges, and safe resume validators', async () => {
        await db.put('archive.zip', '', { metadata: { Channel: 'CloudflareR2', FileName: 'archive.zip', FileType: 'application/zip' } });
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        const source = 'abcdefgh';
        let reads = 0;
        const objectMetadata = {
            size: source.length, httpEtag: '"file-v1"', uploaded: new Date('2026-01-02T03:04:05Z'),
            writeHttpMetadata(headers) { headers.set('Content-Type', 'application/zip'); },
        };
        const env = { img_r2: {
            async head() { return objectMetadata; },
            async get(id, options) {
                reads++;
                const range = options?.range;
                return { ...objectMetadata, range, body: new Response(range ? source.slice(range.offset, range.offset + range.length) : source).body };
            },
        } };
        const request = (headers = {}, method = 'GET') => route.onRequest(createContext('https://test/file/archive.zip?download=1', {
            method, headers, params: { path: 'archive.zip' }, env,
        }));
        const head = await request({ Range: 'bytes=0-1' }, 'HEAD');
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('Content-Length'), '8');
        assert.equal(head.headers.get('ETag'), '"file-v1"');
        assert.equal(head.headers.get('Last-Modified'), 'Fri, 02 Jan 2026 03:04:05 GMT');
        assert.equal(await head.text(), '');
        assert.equal(reads, 0, 'HEAD must not read the body');

        for (const [range, expected, contentRange] of [
            ['bytes=2-4', 'cde', 'bytes 2-4/8'],
            ['bytes=6-', 'gh', 'bytes 6-7/8'],
            ['bytes=-3', 'fgh', 'bytes 5-7/8'],
            ['bytes=-20', source, 'bytes 0-7/8'],
            ['bytes=6-99', 'gh', 'bytes 6-7/8'],
        ]) {
            const response = await request({ Range: range, 'If-Range': '"file-v1"' });
            assert.equal(response.status, 206, range);
            assert.equal(response.headers.get('Content-Length'), String(expected.length));
            assert.equal(response.headers.get('Content-Range'), contentRange);
            assert.equal(await response.text(), expected);
        }
        for (const range of ['bytes=8-', 'bytes=4-2', 'bytes=-0']) {
            const before = reads;
            const response = await request({ Range: range });
            assert.equal(response.status, 416, range);
            assert.equal(response.headers.get('Content-Range'), 'bytes */8');
            assert.equal(reads, before, 'invalid ranges must not read the body');
        }
        for (const validator of ['"old-file"', 'W/"file-v1"', 'Thu, 01 Jan 2026 00:00:00 GMT', 'Sat, 03 Jan 2026 00:00:00 GMT']) {
            const response = await request({ Range: 'bytes=6-', 'If-Range': validator });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('Content-Length'), '8');
            assert.equal(response.headers.has('Content-Range'), false);
            assert.equal(await response.text(), source);
        }
        const currentDate = await request({ Range: 'bytes=6-', 'If-Range': 'Fri, 02 Jan 2026 03:04:05 GMT' });
        assert.equal(currentDate.status, 206);
        assert.equal(await currentDate.text(), 'gh');
        for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=invalid']) {
            const response = await request({ Range: range });
            assert.equal(response.status, 200);
            assert.equal(await response.text(), source);
        }
    });

    it('returns empty R2 downloads correctly and reports missing objects as 404', async () => {
        await db.put('empty.zip', '', { metadata: { Channel: 'CloudflareR2', FileName: 'empty.zip', FileType: 'application/zip' } });
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        const env = { img_r2: {
            async head() { return { size: 0, writeHttpMetadata() {} }; },
            async get() { return { size: 0, body: new Response('').body, writeHttpMetadata() {} }; },
        } };
        const request = (headers = {}) => route.onRequest(createContext('https://test/file/empty.zip?download=1', {
            headers, params: { path: 'empty.zip' }, env,
        }));
        const response = await request();
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Content-Length'), '0');
        assert.equal(await response.text(), '');
        assert.equal((await request({ Range: 'bytes=0-' })).status, 416);
        env.img_r2.get = async () => null;
        assert.equal((await request()).status, 404);
    });

    it('keeps HEAD and resumed downloads compatible with the real local R2 adapter', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'pan-file-read-'));
        const storage = new LocalR2Storage(directory);
        try {
            await storage.put('archive.zip', 'abcdefgh');
            await db.put('archive.zip', '', { metadata: { Channel: 'CloudflareR2', FileName: 'archive.zip', FileType: 'application/zip' } });
            const route = await loadFunction('functions/file/[[path]].js', {
                ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
                fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
            });
            const request = (headers = {}, method = 'GET') => route.onRequest(createContext('https://test/file/archive.zip?download=1', {
                method, headers, params: { path: 'archive.zip' }, env: { img_r2: storage },
            }));
            const head = await request({}, 'HEAD');
            assert.equal(head.status, 200);
            assert.equal(head.headers.get('Content-Length'), '8');
            assert.equal(await head.text(), '');
            const resumed = await request({ Range: 'bytes=-3' });
            assert.equal(resumed.status, 206);
            assert.equal(resumed.headers.get('Content-Range'), 'bytes 5-7/8');
            assert.equal(await resumed.text(), 'fgh');
        } finally {
            await storage.delete('archive.zip');
            await rmdir(directory);
        }
    });

    it('plays audio inline with byte-exact Range responses and explicit downloads', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'pan-media-read-'));
        const storage = new LocalR2Storage(directory);
        try {
            const source = Buffer.from('RIFFdataWAVE');
            await storage.put('voice.wav', source);
            await db.put('voice.wav', '', { metadata: { Channel: 'CloudflareR2', FileName: 'voice.wav', FileType: 'application/octet-stream' } });
            const route = await loadFunction('functions/file/[[path]].js', {
                ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
                fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
            });
            const request = (url, headers = {}) => route.onRequest(createContext(url, {
                headers, params: { path: 'voice.wav' }, env: { img_r2: storage },
            }));

            const full = await request('https://test/file/voice.wav');
            assert.equal(full.status, 200);
            assert.equal(full.headers.get('Content-Type'), 'audio/wav');
            assert.match(full.headers.get('Content-Disposition'), /^inline;/);
            assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
            assert.deepEqual(Buffer.from(await full.arrayBuffer()), source);

            const partial = await request('https://test/file/voice.wav', { Range: 'bytes=4-7' });
            assert.equal(partial.status, 206);
            assert.equal(partial.headers.get('Content-Type'), 'audio/wav');
            assert.equal(partial.headers.get('Content-Range'), `bytes 4-7/${source.length}`);
            assert.equal(partial.headers.get('Content-Length'), '4');
            assert.equal(await partial.text(), 'data');

            const download = await request('https://test/file/voice.wav?download=1');
            assert.equal(download.status, 200);
            assert.match(download.headers.get('Content-Disposition'), /^attachment;/);
            assert.deepEqual(Buffer.from(await download.arrayBuffer()), source);
        } finally {
            await storage.delete('voice.wav');
            await rmdir(directory);
        }
    });

    it('maps extensionless playback tokens to the original file route', async () => {
        const fileName = '第 1 课 100%.mp3';
        const token = Buffer.from(fileName, 'utf8').toString('base64url');
        let delegatedContext;
        const route = await loadFunction('functions/play/[[path]].js', {
            onRequest: async context => {
                delegatedContext = context;
                return new Response('media', {
                    status: 206,
                    headers: { 'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 0-4/5' },
                });
            },
        });

        const response = await route.onRequest(createContext(`https://test/play/${token}?download=0`, {
            headers: { Range: 'bytes=0-4' },
            params: { path: token },
        }));

        assert.equal(response.status, 206);
        assert.equal(await response.text(), 'media');
        assert.equal(delegatedContext.params.path, fileName);
        assert.equal(delegatedContext.request.method, 'GET');
        assert.equal(delegatedContext.request.headers.get('Range'), 'bytes=0-4');
        const delegatedUrl = new URL(delegatedContext.request.url);
        assert.equal(decodeURIComponent(delegatedUrl.pathname), `/file/${fileName}`);
        assert.equal(delegatedUrl.search, '?download=0');

        const invalid = await route.onRequest(createContext('https://test/play/not*valid', {
            params: { path: 'not*valid' },
        }));
        assert.equal(invalid.status, 400);
        const unsupported = await route.onRequest(createContext(`https://test/play/${token}`, {
            method: 'POST',
            params: { path: token },
        }));
        assert.equal(unsupported.status, 405);
    });

    it('keeps active content downloadable and allows explicit file downloads', async () => {
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, ...downloadPage,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        for (const [id, type, query, disposition] of [
            ['page.html', 'text/html', '', 'landing'],
            ['vector.svg', 'image/svg+xml', '', 'landing'],
            ['archive.zip', 'application/zip', '', 'landing'],
            ['photo.png', 'image/png', '', 'inline'],
            ['video.mp4', 'video/mp4', '', 'inline'],
            ['song.mp3', 'audio/mpeg', '', 'inline'],
            ['photo.png', 'image/png', '?download=1', 'attachment'],
            ['page.html', 'text/html', '?download=1', 'attachment'],
        ]) {
            await db.put(id, '', { metadata: { Channel: 'CloudflareR2', FileName: id, FileType: type } });
            const ctx = createContext(`https://test/file/${id}${query}`, {
                params: { path: id },
                env: { img_r2: { async get() {
                    if (disposition === 'landing') assert.fail('landing page must not read file bytes');
                    return { body: new Response('file').body, writeHttpMetadata() {} };
                } } },
            });
            const response = await route.onRequest(ctx);
            assert.equal(response.status, 200);
            if (disposition === 'landing') {
                const html = await response.text();
                assert.match(response.headers.get('Content-Type'), /^text\/html/);
                assert.match(html, new RegExp(`href="/file/${id}\\?download=1"`));
                continue;
            }
            assert.match(response.headers.get('Content-Disposition'), new RegExp(`^${disposition};`));
            assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
        }
    });
});
