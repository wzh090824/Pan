import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import sharp from 'sharp';
import { dockerImageProcessor } from '../deploy/server/imageProcessor.js';

const NativeRequest = globalThis.Request;
const NativeResponse = globalThis.Response;

describe('native image processor compatibility', function () {
    this.timeout(10000);
    let source;

    before(async () => {
        source = await sharp({
            create: { width: 24, height: 16, channels: 4, background: { r: 25, g: 90, b: 160, alpha: 1 } },
        }).png().toBuffer();
    });

    for (const [mimeType, format] of [
        ['image/jpeg', 'jpeg'],
        ['image/png', 'png'],
        ['image/webp', 'webp'],
        ['image/avif', 'heif'],
        ['image/gif', 'gif'],
    ]) {
        it(`converts real PNG bytes to ${mimeType} through the production processor`, async () => {
            const response = await dockerImageProcessor.transform(new NativeResponse(source).body, {
                sourceType: 'image/png', outputFormat: mimeType, width: 12,
            });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('Content-Type'), mimeType);
            const bytes = Buffer.from(await response.arrayBuffer());
            assert.equal(Number(response.headers.get('Content-Length')), bytes.length);
            const decoded = await sharp(bytes).metadata();
            assert.equal(decoded.format, format);
            assert.equal(decoded.width, 12);
            assert.equal(decoded.height, 8);
        });
    }

    it('preserves the default no-enlargement behavior and explicit squeeze dimensions', async () => {
        const retained = await dockerImageProcessor.transform(new NativeResponse(source).body, {
            sourceType: 'image/png', outputFormat: 'image/png', width: 48,
        });
        const retainedSize = await sharp(Buffer.from(await retained.arrayBuffer())).metadata();
        assert.deepEqual([retainedSize.width, retainedSize.height], [24, 16]);

        const squeezed = await dockerImageProcessor.transform(new NativeResponse(source).body, {
            sourceType: 'image/png', outputFormat: 'image/png', width: 10, height: 10, fit: 'squeeze',
        });
        const squeezedSize = await sharp(Buffer.from(await squeezed.arrayBuffer())).metadata();
        assert.deepEqual([squeezedSize.width, squeezedSize.height], [10, 10]);
    });

    it('rejects malformed images instead of returning successful image bytes', async () => {
        await assert.rejects(dockerImageProcessor.transform(new NativeResponse('not an image').body, {
            sourceType: 'image/png', outputFormat: 'image/png', width: 12,
        }), /unsupported image format/i);
    });
});

describe('Node adapter HTTP compatibility', function () {
    this.timeout(10000);
    const temporaryParent = realpathSync(tmpdir());
    const prefix = 'pan-server-compatibility-';
    const fileContents = Buffer.from('Pan static file \u4e2d\u6587');
    const streamedContents = Buffer.from([0, 255, 17, 23, 45, 128]);
    const secretContents = 'private fixture must never be served';
    let directory, server, port;

    before(async () => {
        directory = mkdtempSync(join(temporaryParent, prefix));
        const publicDirectory = join(directory, 'public');
        mkdirSync(join(publicDirectory, 'protected'), { recursive: true });
        writeFileSync(join(publicDirectory, 'asset.txt'), fileContents);
        writeFileSync(join(publicDirectory, 'empty.txt'), '');
        writeFileSync(join(publicDirectory, 'protected', 'secret.txt'), secretContents);
        writeFileSync(join(directory, 'secret.txt'), secretContents);

        const app = new Hono();
        app.get('/api/bytes', () => new NativeResponse(new ReadableStream({
            start(controller) {
                controller.enqueue(streamedContents.subarray(0, 2));
                controller.enqueue(streamedContents.subarray(2));
                controller.close();
            },
        }), {
            status: 200,
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(streamedContents.length),
                'Content-Disposition': 'attachment; filename="test.bin"',
            },
        }));
        app.post('/api/echo', async c => new NativeResponse(JSON.stringify(await c.req.json()), {
            status: 201, headers: { 'Content-Type': 'application/json' },
        }));
        app.use('/protected/*', c => c.text('Forbidden', 403));
        app.use('/*', serveStatic({ root: publicDirectory }));
        app.notFound(c => c.text('Not found', 404));

        // Exercise the production bridge with the adapter's default lightweight
        // Request/Response globals; restore them after this isolated suite.
        server = await new Promise((resolve, reject) => {
            const listeningServer = serve({
                hostname: '127.0.0.1',
                port: 0,
                fetch: async (request, env, executionCtx) => {
                    const response = await app.fetch(request, env, executionCtx);
                    return new NativeResponse(response.body, {
                        status: response.status, statusText: response.statusText, headers: response.headers,
                    });
                },
            }, () => resolve(listeningServer));
            listeningServer.once('error', reject);
        });
        port = server.address().port;
    });

    after(async () => {
        try {
            if (server) {
                await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            }
        } finally {
            globalThis.Request = NativeRequest;
            globalThis.Response = NativeResponse;
            if (directory) {
                const resolvedDirectory = realpathSync(directory);
                assert.equal(dirname(resolvedDirectory), temporaryParent);
                assert.ok(basename(resolvedDirectory).startsWith(prefix));
                rmSync(resolvedDirectory, { recursive: true, force: true });
            }
        }
    });

    function read(path, { method = 'GET', headers = {}, body } = {}) {
        return new Promise((resolve, reject) => {
            const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers }, response => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
                response.on('error', reject);
            });
            req.on('error', reject);
            req.setTimeout(5000, () => req.destroy(new Error('Loopback fixture request timed out')));
            req.end(body);
        });
    }

    it('serves static content and HEAD metadata over a real loopback server', async () => {
        const get = await read('/asset.txt');
        assert.equal(get.status, 200);
        assert.deepEqual(get.body, fileContents);
        assert.match(get.headers['content-type'], /^text\/plain/);
        assert.equal(Number(get.headers['content-length']), fileContents.length);
        const head = await read('/asset.txt', { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.body.length, 0);
        assert.equal(head.headers['content-length'], get.headers['content-length']);
        assert.equal(head.headers['last-modified'], get.headers['last-modified']);
    });

    it('retains static suffix ranges, unsatisfiable ranges and zero-byte files', async () => {
        const ranged = await read('/asset.txt', { headers: { Range: 'bytes=-3' } });
        assert.equal(ranged.status, 206);
        assert.deepEqual(ranged.body, fileContents.subarray(-3));
        assert.equal(ranged.headers['content-range'], `bytes ${fileContents.length - 3}-${fileContents.length - 1}/${fileContents.length}`);
        const invalid = await read('/asset.txt', { headers: { Range: 'bytes=9999-' } });
        assert.equal(invalid.status, 416);
        assert.equal(invalid.body.length, 0);
        const empty = await read('/empty.txt');
        assert.equal(empty.status, 200);
        assert.equal(empty.body.length, 0);
        assert.equal(empty.headers['content-length'], '0');
    });

    it('preserves streamed byte responses, download headers and body-free HEAD responses', async () => {
        const get = await read('/api/bytes');
        assert.equal(get.status, 200);
        assert.deepEqual(get.body, streamedContents);
        assert.equal(get.headers['content-disposition'], 'attachment; filename="test.bin"');
        const head = await read('/api/bytes', { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.body.length, 0);
        assert.equal(head.headers['content-length'], String(streamedContents.length));
        assert.equal(head.headers['content-disposition'], get.headers['content-disposition']);
    });

    it('reads request bodies and preserves status and headers through native responses', async () => {
        const data = { filename: '\u6587\u6863.zip', size: 0 };
        const response = await read('/api/echo', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
        });
        assert.equal(response.status, 201);
        assert.equal(response.headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(response.body), data);
    });

    it('does not serve protected or outside files through encoded and backslash paths', async () => {
        for (const path of ['/protected/secret.txt', '/%70rotected/secret.txt', '/%2570rotected/secret.txt', '/..%5Csecret.txt', '/%2e%2e%5csecret.txt']) {
            const response = await read(path);
            assert.ok([400, 403, 404].includes(response.status), `${path}: ${response.status}`);
            assert.equal(response.body.includes(secretContents), false, path);
        }
    });
});
