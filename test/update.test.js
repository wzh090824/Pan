import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';

describe('update files', () => {
    let fixture, metadata, rename, move;
    const original = {
        Channel: 'CloudflareR2', FileName: 'original.png', FileType: 'image/png',
        FileSizeBytes: 12, TimeStamp: 123, Directory: 'album/', Tags: ['keep'],
    };

    beforeEach(async () => {
        fixture = await managementFixture();
        Object.assign(fixture.mocks, await loadFunction('functions/utils/fileMove.js', fixture.mocks));
        metadata = await loadFunction('functions/api/manage/metadata/[[path]].js', fixture.mocks);
        rename = await loadFunction('functions/api/manage/rename/[[path]].js', fixture.mocks);
        move = await loadFunction('functions/api/manage/move/[[path]].js', fixture.mocks);
        await fixture.seed([{ id: 'album/photo.png', metadata: original }]);
    });

    function context(action, { id = 'album/photo.png', body, method = 'POST', query = '' } = {}) {
        return createContext(`https://test/api/manage/${action}/${id}${query}`, {
            method, body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
            env: fixture.env, params: { path: encodeURIComponent(id.replaceAll('/', ',')) },
        });
    }

    it('updates only allowed metadata fields and preserves file content and other metadata', async () => {
        const ctx = context('metadata', { method: 'PATCH', body: {
            FileName: '显示名称.jpg', FileType: 'image/jpeg', Channel: 'External', FileSizeBytes: 999, Tags: ['replace'],
        } });
        const response = await metadata.onRequest(ctx);
        assert.equal(response.status, 200);
        const expected = { ...original, FileName: '显示名称.jpg', FileType: 'image/jpeg' };
        assert.deepEqual((await response.json()).metadata, expected);
        assert.deepEqual(await fixture.db.getWithMetadata('album/photo.png'), { value: 'record-value', metadata: expected });
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        const index = await fixture.readFiles(ctx);
        assert.equal(index.success, true);
        assert.deepEqual(index.files, [{ id: 'album/photo.png', metadata: expected }]);
    });

    it('removes historical credentials from persisted metadata, response and index when editing', async () => {
        await fixture.seed([{ id: 'album/photo.png', metadata: {
            ...original, S3SecretAccessKey: 'test-secret', TgBotToken: 'test-token', WebDAVPassword: 'test-password', S3Endpoint: 'https://old.invalid',
        } }]);
        const ctx = context('metadata', { method: 'PATCH', body: { FileName: 'updated.png' } });
        const response = await metadata.onRequest(ctx);
        assert.equal(response.status, 200);
        const expected = { ...original, FileName: 'updated.png' };
        assert.deepEqual((await response.json()).metadata, expected);
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, expected);
        assert.deepEqual((await fixture.readFiles(ctx)).files[0].metadata, expected);
    });

    it('rejects invalid metadata edits and missing records without writing', async () => {
        for (const [options, status] of [
            [{ method: 'GET' }, 405],
            [{ method: 'PATCH', body: '{' }, 400],
            [{ method: 'PATCH', body: { FileSizeBytes: 999 } }, 400],
            [{ method: 'PATCH', id: 'missing.png', body: { FileName: 'new.png' } }, 404],
        ]) {
            const ctx = context('metadata', options);
            assert.equal((await metadata.onRequest(ctx)).status, status);
            assert.deepEqual(ctx.backgroundTasks, []);
        }
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
    });

    it('renames a file across directories while preserving metadata, content and index consistency', async () => {
        const ctx = context('rename', { body: { newFileId: 'new/renamed.png' } });
        const response = await rename.onRequest(ctx);
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.newFileId, 'new/renamed.png');
        const expected = { ...original, Directory: 'new/' };
        assert.deepEqual(result.metadata, expected);
        assert.equal(await fixture.db.getWithMetadata('album/photo.png'), null);
        assert.deepEqual(await fixture.db.getWithMetadata('new/renamed.png'), { value: 'record-value', metadata: expected });
        assert.equal(fixture.objects.has('album/photo.png'), false);
        assert.equal(fixture.objects.get('new/renamed.png'), 'file-content');
        assert.deepEqual((await fixture.readFiles(ctx)).files, [{ id: 'new/renamed.png', metadata: expected }]);
        assert.deepEqual(fixture.purges, [
            ['file', 'https://test/file/album/photo.png'], ['random', 'https://test', 'album', 'new'], ['public', 'https://test', 'album', 'new'],
        ]);
    });

    it('rejects rename collisions without overwriting either record or object', async () => {
        await fixture.seed([
            { id: 'album/photo.png', metadata: original },
            { id: 'existing.png', value: 'target-value', metadata: { ...original, FileName: 'target.png' } },
        ]);
        const ctx = context('rename', { body: { newFileId: 'existing.png' } });
        const response = await rename.onRequest(ctx);
        assert.equal(response.status, 409);
        assert.equal((await fixture.db.getWithMetadata('album/photo.png')).value, 'record-value');
        assert.equal((await fixture.db.getWithMetadata('existing.png')).value, 'target-value');
        assert.equal(fixture.objects.has('album/photo.png'), true);
        assert.deepEqual(ctx.backgroundTasks, []);
        assert.deepEqual(fixture.purges, []);
    });

    it('validates rename method, JSON, name and source existence before changing records', async () => {
        for (const [options, status] of [
            [{ method: 'GET' }, 405], [{ body: '{' }, 400],
            [{ body: { newFileId: ' ' } }, 400],
            [{ id: '', body: { newFileId: 'new.png' } }, 400],
            [{ id: 'missing.png', body: { newFileId: 'new.png' } }, 404],
        ]) {
            const ctx = context('rename', options);
            assert.equal((await rename.onRequest(ctx)).status, status);
            assert.deepEqual(ctx.backgroundTasks, []);
        }
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
        assert.equal(fixture.objects.has('album/photo.png'), true);
    });

    for (const [destination, newId, directory] of [['new/folder', 'new/folder/photo.png', 'new/folder/'], ['', 'photo.png', '']]) {
        it(`moves a file to ${destination || 'the root'} and preserves its name and metadata`, async () => {
            const ctx = context('move', { query: `?dist=${destination}` });
            const response = await move.onRequest(ctx);
            assert.equal(response.status, 200);
            assert.equal((await response.json()).newFileId, newId);
            assert.equal(await fixture.db.getWithMetadata('album/photo.png'), null);
            const expected = { ...original, Directory: directory };
            assert.deepEqual((await fixture.db.getWithMetadata(newId)).metadata, expected);
            assert.equal(fixture.objects.get(newId), 'file-content');
            assert.equal(fixture.objects.has('album/photo.png'), false);
            assert.deepEqual((await fixture.readFiles(ctx)).files, [{ id: newId, metadata: expected }]);
        });
    }

    it('treats moving a file into its current directory as a no-op', async () => {
        const ctx = context('move', { query: '?dist=album' });
        const response = await move.onRequest(ctx);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).newFileId, 'album/photo.png');
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.deepEqual(ctx.backgroundTasks, []);
        assert.deepEqual(fixture.purges, []);
    });

    it('rejects a move collision without overwriting either file', async () => {
        await fixture.db.put('backup/photo.png', 'target-record', { metadata: { ...original, FileName: 'target.png' } });
        fixture.objects.set('backup/photo.png', 'target-content');
        const ctx = context('move', { query: '?dist=backup' });
        const response = await move.onRequest(ctx);
        assert.equal(response.status, 409);
        assert.equal((await response.json()).success, false);
        assert.equal((await fixture.db.getWithMetadata('album/photo.png')).value, 'record-value');
        assert.equal((await fixture.db.getWithMetadata('backup/photo.png')).value, 'target-record');
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.equal(fixture.objects.get('backup/photo.png'), 'target-content');
        assert.deepEqual(ctx.backgroundTasks, []);
        assert.deepEqual(fixture.purges, []);
    });

    it('preserves the source object if saving the destination metadata fails', async () => {
        const put = fixture.db.put;
        fixture.db.put = async (key, ...args) => {
            if (key === 'backup/photo.png') throw new Error('metadata unavailable');
            return put(key, ...args);
        };
        const ctx = context('move', { query: '?dist=backup' });
        const response = await move.onRequest(ctx);
        assert.equal(response.status, 400);
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
        assert.deepEqual(ctx.backgroundTasks, []);
    });

    it('preserves the original R2 file when rename cannot save the destination metadata', async () => {
        const put = fixture.db.put;
        fixture.db.put = async (key, ...args) => {
            if (key === 'new/renamed.png') throw new Error('metadata unavailable');
            return put(key, ...args);
        };
        const ctx = context('rename', { body: { newFileId: 'new/renamed.png' } });
        const response = await rename.onRequest(ctx);
        assert.equal(response.status, 500);
        assert.equal((await response.json()).success, false);
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.deepEqual(await fixture.db.getWithMetadata('album/photo.png'), { value: 'record-value', metadata: original });
        assert.equal(await fixture.db.getWithMetadata('new/renamed.png'), null);
        assert.deepEqual(ctx.backgroundTasks, []);
        assert.deepEqual(fixture.purges, []);
    });

    it('preserves the R2 content metadata and custom metadata when renaming', async () => {
        const originalGet = fixture.env.img_r2.get;
        const originalPut = fixture.env.img_r2.put;
        const httpMetadata = { contentType: 'image/png', cacheControl: 'private' };
        const customMetadata = { checksum: 'test-checksum' };
        let copiedOptions;
        fixture.env.img_r2.get = async id => ({ ...await originalGet(id), httpMetadata, customMetadata });
        fixture.env.img_r2.put = async (id, body, options) => {
            copiedOptions = options;
            await originalPut(id, body);
        };
        const ctx = context('rename', { body: { newFileId: 'new/renamed.png' } });
        const response = await rename.onRequest(ctx);
        assert.equal(response.status, 200);
        assert.deepEqual(copiedOptions, { httpMetadata, customMetadata });
        assert.equal(fixture.objects.get('new/renamed.png'), 'file-content');
        assert.equal((await fixture.db.getWithMetadata('new/renamed.png')).metadata.FileName, original.FileName);
        await Promise.all(ctx.backgroundTasks);
    });

    it('rejects moving a folder into itself or a descendant before listing or moving files', async () => {
        const route = await loadFunction('functions/api/manage/move/[[path]].js', fixture.mocks, {
            fetch: () => assert.fail('must not list a folder inside itself'),
        });
        for (const dist of ['album', 'album/sub']) {
            const ctx = context('move', { id: 'album', query: `?folder=true&dist=${dist}` });
            const response = await route.onRequest(ctx);
            assert.equal(response.status, 400);
            assert.equal((await response.json()).success, false);
            assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
            assert.deepEqual(ctx.backgroundTasks, []);
        }
    });

    it('reports folder move conflicts while preserving the existing target and the source', async () => {
        await fixture.db.put('backup/album/photo.png', 'target-record', { metadata: original });
        fixture.objects.set('backup/album/photo.png', 'target-content');
        const route = await loadFunction('functions/api/manage/move/[[path]].js', fixture.mocks, {
            fetch: async () => new Response(JSON.stringify({ files: [{ name: 'album/photo.png' }], directories: [] })),
        });
        const ctx = context('move', { id: 'album', query: '?folder=true&dist=backup' });
        const response = await route.onRequest(ctx);
        assert.equal(response.status, 409);
        assert.deepEqual(await response.json(), { success: false, processed: [], failed: ['album/photo.png'] });
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.equal(fixture.objects.get('backup/album/photo.png'), 'target-content');
        assert.deepEqual(ctx.backgroundTasks, []);
    });

    for (const action of ['rename', 'move']) {
        it(`preserves the source when ${action} cannot copy the R2 object`, async () => {
            fixture.env.img_r2.put = async () => { throw new Error('storage unavailable'); };
            const ctx = context(action, { body: { newFileId: 'new.png' }, query: '?dist=new' });
            const response = await (action === 'rename' ? rename : move).onRequest(ctx);
            assert.equal(response.status, action === 'rename' ? 500 : 400);
            assert.equal((await response.json()).success, false);
            assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
            assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
            assert.equal(fixture.objects.size, 1);
            assert.deepEqual(ctx.backgroundTasks, []);
            assert.deepEqual(fixture.purges, []);
        });

        it(`keeps legacy Telegram ${action} unsupported without changing the record`, async () => {
            await fixture.seed([{ id: 'legacy.png', metadata: { Channel: 'Telegram', FileName: 'legacy.png' } }]);
            const ctx = context(action, { id: 'legacy.png', body: { newFileId: 'new.png' }, query: '?dist=new' });
            const response = await (action === 'rename' ? rename : move).onRequest(ctx);
            assert.equal(response.status, 400);
            assert.equal((await response.json()).success, false);
            assert.notEqual(await fixture.db.getWithMetadata('legacy.png'), null);
            assert.deepEqual(ctx.backgroundTasks, []);
        });
    }
});
