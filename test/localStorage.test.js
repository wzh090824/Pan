import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LocalR2Storage } from '../deploy/server/r2Storage.js';

describe('local R2 storage metadata', () => {
    const temporaryParent = realpathSync(tmpdir());
    const prefix = 'pan-local-storage-';
    let directory, storage;

    beforeEach(() => {
        directory = mkdtempSync(join(temporaryParent, prefix));
        storage = new LocalR2Storage(directory);
    });

    afterEach(() => {
        // Delete only this suite's freshly created directory, never application data.
        const resolvedDirectory = realpathSync(directory);
        assert.equal(dirname(resolvedDirectory), temporaryParent);
        assert.ok(basename(resolvedDirectory).startsWith(prefix));
        rmSync(resolvedDirectory, { recursive: true, force: true });
    });

    it('returns null for absent objects through HEAD and GET', async () => {
        assert.equal(await storage.head('missing.bin'), null);
        assert.equal(await storage.get('missing.bin'), null);
    });

    it('returns metadata without delegating to GET or providing a body', async () => {
        const key = 'documents/报告.txt';
        const bytes = Buffer.from('Pan 文件内容');
        await storage.put(key, bytes);
        storage.get = () => assert.fail('HEAD must not open the GET content stream');

        const head = await storage.head(key);
        const stats = statSync(join(directory, key));
        assert.equal(head.size, bytes.length);
        assert.equal(head.uploaded.getTime(), stats.mtime.getTime());
        assert.equal('body' in head, false);
        assert.equal('etag' in head, false);
        assert.equal('httpEtag' in head, false);
        const headers = new Headers();
        head.writeHttpMetadata(headers);
        assert.equal(headers.get('Last-Modified'), stats.mtime.toUTCString());
        assert.equal(headers.has('ETag'), false);
    });

    it('uses consistent metadata for HEAD, full GET, and ranged GET', async () => {
        const key = 'archive.bin';
        const bytes = Buffer.from([0, 255, 34, 67, 128, 99]);
        await storage.put(key, bytes);

        const head = await storage.head(key);
        const full = await storage.get(key);
        const fullBody = Buffer.from(await new Response(full.body).arrayBuffer());
        assert.deepEqual(fullBody, bytes);
        const ranged = await storage.get(key, { range: { offset: 2, length: 3 } });
        assert.deepEqual(Buffer.from(await new Response(ranged.body).arrayBuffer()), bytes.subarray(2, 5));
        assert.deepEqual(ranged.range, { offset: 2, length: 3 });

        for (const object of [full, ranged]) {
            assert.equal(object.size, head.size);
            assert.equal(object.uploaded.getTime(), head.uploaded.getTime());
            assert.deepEqual(object.httpMetadata, head.httpMetadata);
            const headers = new Headers();
            object.writeHttpMetadata(headers);
            assert.equal(headers.get('Last-Modified'), head.uploaded.toUTCString());
            assert.equal(headers.has('ETag'), false);
        }
    });

    it('supports zero-byte objects through metadata and content reads', async () => {
        await storage.put('empty.txt', new Uint8Array());
        const head = await storage.head('empty.txt');
        const object = await storage.get('empty.txt');
        assert.equal(head.size, 0);
        assert.ok(Number.isFinite(head.uploaded.getTime()));
        assert.equal(object.size, 0);
        assert.equal((await new Response(object.body).arrayBuffer()).byteLength, 0);
    });

    it('reads the current modification time instead of caching stale metadata', async () => {
        await storage.put('file.txt', 'first');
        const path = join(directory, 'file.txt');
        const earlier = new Date('2024-01-01T12:00:00Z');
        const later = new Date('2024-01-02T12:00:00Z');
        utimesSync(path, earlier, earlier);
        const before = await storage.head('file.txt');
        await storage.put('file.txt', 'updated contents');
        utimesSync(path, later, later);
        const after = await storage.head('file.txt');

        assert.equal(before.uploaded.toUTCString(), earlier.toUTCString());
        assert.equal(after.uploaded.toUTCString(), later.toUTCString());
        assert.equal(after.size, Buffer.byteLength('updated contents'));
        await storage.delete('file.txt');
        assert.equal(await storage.head('file.txt'), null);
    });
});
