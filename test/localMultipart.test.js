import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { LocalR2Storage } from '../deploy/server/r2Storage.js';

describe('local object write integrity', () => {
    let directory, storage;
    const parent = realpathSync(tmpdir());
    beforeEach(() => {
        directory = mkdtempSync(join(parent, 'pan-write-test-'));
        storage = new LocalR2Storage(join(directory, 'objects'));
    });
    afterEach(() => {
        const target = realpathSync(directory);
        assert.equal(dirname(target), parent);
        assert.ok(basename(target).startsWith('pan-write-test-'));
        rmSync(target, { recursive: true, force: true });
    });
    const contents = async (storage, key) => Buffer.from(await new Response((await storage.get(key)).body).arrayBuffer());

    it('streams input without calling Blob.arrayBuffer and publishes exact bytes', async () => {
        const blob = new Blob([new Uint8Array([0, 255, 42, 128])]);
        blob.arrayBuffer = () => assert.fail('A whole-file buffer must not be requested');
        await storage.put('中文/100% 🧾.bin', blob);
        assert.deepEqual(await contents(storage, '中文/100% 🧾.bin'), Buffer.from([0, 255, 42, 128]));
    });

    it('keeps the previous file and removes the temporary write when a source stream fails', async () => {
        await storage.put('document.bin', 'original');
        const interrupted = Readable.from((async function* () { yield 'incomplete'; throw new Error('connection interrupted'); })());
        await assert.rejects(storage.put('document.bin', interrupted), /interrupted/);
        assert.equal((await contents(storage, 'document.bin')).toString(), 'original');
        assert.deepEqual(readdirSync(storage.basePath), ['document.bin']);
    });

    it('rejects object traversal, reserved session paths and symlink escape before touching external data', async () => {
        const outside = join(directory, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'keep.txt'), 'keep');
        for (const key of ['../outside/keep.txt', '/outside/keep.txt', 'C:\\outside\\keep.txt', 'a/../b', 'a/./b', 'a\\b', '_multipart/session', '', 'bad\0.bin']) {
            await assert.rejects(storage.put(key, 'overwritten'));
            await assert.rejects(storage.delete(key));
        }
        symlinkSync(outside, join(storage.basePath, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(storage.get('linked/keep.txt'), /Symbolic/);
        await assert.rejects(storage.put('linked/keep.txt', 'overwritten'), /Symbolic/);
        await assert.rejects(storage.delete('linked/keep.txt'), /Symbolic/);
        assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep');
    });

    it('merges verified parts in order without mutating the caller manifest', async () => {
        const upload = await storage.createMultipartUpload('backup.zip');
        const first = await upload.uploadPart(1, Buffer.from([0, 255]));
        const second = await upload.uploadPart(2, 'Pan');
        await assert.rejects(storage.put(`_MuLtIpArT/${upload.uploadId}/_key`, 'other.zip'), /Invalid object key/);
        const manifest = [second, first];
        const result = await upload.complete(manifest);
        assert.equal(result.size, 5);
        assert.deepEqual(await contents(storage, 'backup.zip'), Buffer.from([0, 255, 80, 97, 110]));
        assert.deepEqual(manifest, [second, first]);
        assert.equal(existsSync(join(storage.basePath, '_multipart', upload.uploadId)), false);
    });

    it('keeps a completed object published when best-effort session cleanup fails', async () => {
        const upload = await storage.createMultipartUpload('published.bin');
        const part = await upload.uploadPart(1, 'published bytes');
        const originalCleanup = storage._cleanupUpload;
        const originalConsoleError = console.error;
        storage._cleanupUpload = () => {
            const error = new Error('resource busy');
            error.code = 'EBUSY';
            throw error;
        };
        console.error = () => {};
        try {
            const result = await upload.complete([part]);
            assert.equal(result.size, Buffer.byteLength('published bytes'));
            assert.equal((await contents(storage, 'published.bin')).toString(), 'published bytes');
        } finally {
            storage._cleanupUpload = originalCleanup;
            console.error = originalConsoleError;
        }
    });

    it('does not publish missing, duplicate, gapped or checksum-mismatched parts', async () => {
        await storage.put('backup.zip', 'original');
        const upload = await storage.createMultipartUpload('backup.zip');
        const first = await upload.uploadPart(1, 'part one');
        const second = await upload.uploadPart(2, 'part two');
        const manifests = [[], [first, first], [second], [first, { partNumber: 3, etag: second.etag }], [first, { partNumber: 2, etag: '0'.repeat(64) }]];
        for (const parts of manifests) {
            await assert.rejects(upload.complete(parts));
            assert.equal((await contents(storage, 'backup.zip')).toString(), 'original');
            assert.equal(readdirSync(storage.basePath).some(name => name.startsWith('.pan-write-')), false);
        }
        writeFileSync(join(storage.basePath, '_multipart', upload.uploadId, 'part_000002'), 'corrupted');
        await assert.rejects(upload.complete([first, second]), /checksum/);
        assert.equal((await contents(storage, 'backup.zip')).toString(), 'original');
        const replacement = await upload.uploadPart(2, 'retry');
        await upload.complete([first, replacement]);
        assert.equal((await contents(storage, 'backup.zip')).toString(), 'part oneretry');
    });

    it('rejects a session for a different object and malformed part numbers without creating files', async () => {
        const upload = await storage.createMultipartUpload('first.bin');
        assert.throws(() => storage.resumeMultipartUpload('second.bin', upload.uploadId), /match/);
        for (const uploadId of ['..', '../outside', 'not-a-session', '']) {
            assert.throws(() => storage.resumeMultipartUpload('first.bin', uploadId), /Invalid/);
        }
        for (const number of [0, -1, 1.5, NaN, 10001, '1']) await assert.rejects(upload.uploadPart(number, 'bad'), /number/);
        assert.deepEqual(readdirSync(join(storage.basePath, '_multipart', upload.uploadId)), ['_key']);
        await upload.abort();
        await upload.abort();
        assert.equal(existsSync(join(storage.basePath, '_multipart', upload.uploadId)), false);
        await assert.rejects(upload.uploadPart(1, 'late'), /match/);
    });

    it('does not follow a replaced multipart directory when aborting', async () => {
        const upload = await storage.createMultipartUpload('first.bin');
        const session = join(storage.basePath, '_multipart', upload.uploadId);
        // Resolve and check this test-owned session before replacing its empty directory.
        assert.equal(dirname(realpathSync(session)), realpathSync(join(storage.basePath, '_multipart')));
        rmSync(session, { recursive: true });
        const outside = join(directory, 'unrelated');
        mkdirSync(outside);
        writeFileSync(join(outside, 'keep.txt'), 'keep');
        symlinkSync(outside, session, process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(upload.abort(), /Symbolic/);
        assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep');
    });
});
