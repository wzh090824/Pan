import assert from 'node:assert/strict';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { loadFunction } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';
import * as fileTools from '../functions/file/fileTools.js';
import * as imageTransform from '../functions/file/imageTransform.js';
import * as downloadPage from '../functions/file/downloadPage.js';

const sourceId = 'documents/original.zip';
const oldStoragePath = "历史/backup #100%?'()!.zip";

async function remoteFixture(channel, action) {
    const fixture = await managementFixture();
    const targetId = action === 'move' ? 'destination/original.zip' : 'destination/renamed.zip';
    const field = channel === 'S3' ? 'S3FileKey' : 'WebDAVFilePath';
    const metadata = {
        Channel: channel, ChannelName: 'test-storage', FileName: 'original display name.zip',
        FileType: 'application/zip', Directory: 'documents/', [field]: oldStoragePath,
    };
    await fixture.seed([{ id: sourceId, metadata }]);
    const remote = new Map([[oldStoragePath, 'the stored archive bytes']]);
    const events = [];
    const failures = {};
    const get = fixture.db.getWithMetadata;
    const put = fixture.db.put;
    const remove = fixture.db.delete;
    fixture.db.put = async (key, ...args) => {
        if (key === targetId) {
            events.push('write-target');
            if (failures.write === 'before') throw new Error('private database failure');
        }
        await put(key, ...args);
        if (key === targetId && failures.write === 'after') throw new Error('private database timeout');
    };
    fixture.db.getWithMetadata = async key => {
        if (key === targetId && failures.confirmRead && events.includes('write-target')) throw new Error('private read error');
        return get(key);
    };
    fixture.db.delete = async key => {
        if (key === sourceId) {
            events.push('delete-source-record');
            if (failures.deleteRecord === 'before') throw new Error('private database failure');
        }
        await remove(key);
        if (key === sourceId && failures.deleteRecord === 'after') throw new Error('private database timeout');
    };
    const copies = [];
    const deletedKeys = [];
    const client = {
        async send(command) {
            const input = command.input;
            if (command instanceof CopyObjectCommand) {
                events.push('copy');
                if (failures.copy) throw new Error('private storage secret');
                copies.push(input);
                const source = decodeURIComponent(input.CopySource.slice('/test-bucket/'.length));
                assert.equal(source, oldStoragePath);
                assert.equal(remote.has(input.Key), false, 'new S3 key must not overwrite an existing object');
                remote.set(input.Key, remote.get(source));
                return {};
            }
            if (command instanceof DeleteObjectCommand) {
                events.push('delete-remote');
                if (failures.deleteRemote) throw new Error('private storage secret');
                deletedKeys.push(input.Key);
                remote.delete(input.Key);
                return {};
            }
            if (command instanceof GetObjectCommand) {
                assert.equal(remote.has(input.Key), true, 'read must use the persisted actual object key');
                const body = remote.get(input.Key);
                return { Body: new Response(body).body, ContentLength: body.length };
            }
            assert.fail(`Unexpected S3 command ${command.constructor.name}`);
        },
    };
    const pathFromUrl = value => decodeURIComponent(new URL(value).pathname.slice('/dav/'.length));
    async function davFetch(url, options) {
        const path = pathFromUrl(url);
        if (options.method === 'COPY') {
            events.push('copy');
            copies.push(options);
            assert.equal(options.redirect, 'manual');
            assert.equal(options.headers.get('Overwrite'), 'F');
            if (failures.copy) return new Response(null, { status: failures.copy });
            const target = pathFromUrl(options.headers.get('Destination'));
            if (remote.has(target)) return new Response(null, { status: 412 });
            assert.equal(remote.has(path), true);
            remote.set(target, remote.get(path));
            return new Response(null, { status: 201 });
        }
        if (options.method === 'DELETE') {
            events.push('delete-remote');
            if (failures.deleteRemote) return new Response(null, { status: 503 });
            deletedKeys.push(path);
            remote.delete(path);
            return new Response(null, { status: 204 });
        }
        if (options.method === 'GET') {
            assert.equal(remote.has(path), true, 'read must use the persisted WebDAV path');
            return new Response(remote.get(path));
        }
        assert.fail(`Unexpected WebDAV method ${options.method}`);
    }
    const webdav = await loadFunction('functions/utils/storage/webdavAPI.js', {}, { fetch: davFetch });
    const mocks = {
        ...fixture.mocks, ...webdav, CopyObjectCommand, DeleteObjectCommand, GetObjectCommand,
        createS3Client: () => client,
        resolveS3Credentials: async (db, env, record) => ({ bucketName: 'test-bucket', key: record.S3FileKey }),
        resolveWebDAVCredentials: async (db, env, record) => ({ baseUrl: 'https://storage.test/dav/', createDirectory: false, filePath: record.WebDAVFilePath }),
    };
    const originalPurge = mocks.purgeCFCache;
    mocks.purgeCFCache = async (...args) => {
        if (failures.cache) throw new Error('private cache error');
        return originalPurge(...args);
    };
    Object.assign(mocks, await loadFunction('functions/utils/fileMove.js', mocks, { fetch: davFetch }));
    const route = await loadFunction(`functions/api/manage/${action}/[[path]].js`, mocks);
    const context = createContext(`https://pan.test/api/manage/${action}/${sourceId}?dist=destination`, {
        env: fixture.env, params: { path: encodeURIComponent(sourceId) }, method: 'POST',
        body: action === 'rename' ? JSON.stringify({ newFileId: targetId }) : undefined,
    });
    return { ...fixture, route, context, targetId, field, metadata, remote, events, failures, copies, deletedKeys, mocks };
}

describe('remote file moves', () => {
    let consoleLog, consoleWarn, consoleError;
    beforeEach(() => {
        consoleLog = console.log; consoleWarn = console.warn; consoleError = console.error;
        console.log = console.warn = console.error = () => {};
    });
    afterEach(() => {
        console.log = consoleLog; console.warn = consoleWarn; console.error = consoleError;
    });

    for (const channel of ['S3', 'WebDAV']) for (const action of ['move', 'rename']) {
        it(`${channel} ${action} publishes the copy before removing the source and preserves usable storage pointers`, async () => {
            const f = await remoteFixture(channel, action);
            if (channel === 'S3') f.remote.set(f.targetId, 'unregistered object');
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 200);
            assert.equal((await response.json()).success, true);
            assert.deepEqual(f.events.slice(0, 4), ['copy', 'write-target', 'delete-source-record', 'delete-remote']);
            const saved = await f.db.getWithMetadata(f.targetId);
            assert.equal(saved.metadata.FileName, f.metadata.FileName);
            assert.equal(saved.metadata.Directory, 'destination/');
            assert.equal(f.remote.get(saved.metadata[f.field]), 'the stored archive bytes');
            assert.equal(await f.db.getWithMetadata(sourceId), null);
            assert.equal(f.remote.has(oldStoragePath), false);
            assert.deepEqual((await f.readFiles(f.context)).files.map(file => file.id), [f.targetId]);
            if (channel === 'S3') {
                assert.equal(f.remote.get(f.targetId), 'unregistered object');
                assert.match(saved.metadata.S3FileKey, /^pan-moves\/[0-9a-f-]{36}\//);
                assert.equal(f.copies[0].CopySource, '/test-bucket/%E5%8E%86%E5%8F%B2/backup%20%23100%25%3F%27%28%29%21.zip');
            }
            const read = await loadFunction('functions/file/[[path]].js', {
                ...f.mocks, ...fileTools, ...imageTransform, ...downloadPage,
                fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
            });
            const download = await read.onRequest(createContext(`https://pan.test/file/${f.targetId}?download=1`, {
                env: f.env, params: { path: encodeURIComponent(f.targetId) },
            }));
            assert.equal(download.status, 200);
            assert.equal(await download.text(), 'the stored archive bytes');
            const deletion = await loadFunction('functions/api/manage/delete/[[path]].js', f.mocks);
            const result = await deletion.deleteFile(f.env, f.targetId, `https://pan.test/file/${f.targetId}`, new URL('https://pan.test'));
            assert.equal(result.deleted, true);
            assert.equal(f.remote.has(saved.metadata[f.field]), false);
            assert.equal(f.deletedKeys.at(-1), saved.metadata[f.field]);
        });

        it(`${channel} ${action} retains source data when destination metadata fails before writing`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.write = 'before';
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 503);
            const result = await response.json();
            assert.equal(result.state, 'destination_unconfirmed');
            assert.equal(result.sourceRetained, true);
            assert.equal(f.remote.get(oldStoragePath), 'the stored archive bytes');
            assert.deepEqual((await f.db.getWithMetadata(sourceId)).metadata, f.metadata);
            assert.equal(await f.db.getWithMetadata(f.targetId), null);
            assert.deepEqual(f.deletedKeys, []);
            assert.deepEqual(f.context.backgroundTasks, []);
            assert.doesNotMatch(JSON.stringify(result), /private/);
        });

        it(`${channel} ${action} confirms a destination write that committed before throwing`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.write = 'after';
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 200);
            assert.equal((await response.json()).success, true);
            assert.equal(await f.db.getWithMetadata(sourceId), null);
            assert.deepEqual((await f.readFiles(f.context)).files.map(file => file.id), [f.targetId]);
        });

        it(`${channel} ${action} preserves both remote copies if the destination write cannot be confirmed`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.write = 'after';
            f.failures.confirmRead = true;
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 503);
            const result = await response.json();
            assert.equal(result.state, 'destination_unconfirmed');
            assert.equal(result.destinationStorage.field, f.field);
            assert.equal(f.remote.has(result.destinationStorage.path), true);
            assert.equal(f.remote.has(oldStoragePath), true);
            assert.deepEqual(f.deletedKeys, []);
            f.failures.confirmRead = false;
            assert.notEqual(await f.db.getWithMetadata(sourceId), null);
            assert.notEqual(await f.db.getWithMetadata(f.targetId), null);
        });

        it(`${channel} ${action} retains and indexes both files when source record deletion fails`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.deleteRecord = 'before';
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 409);
            const result = await response.json();
            assert.equal(result.state, 'copied');
            assert.equal(result.destinationSaved, true);
            assert.equal(result.sourceRetained, true);
            assert.equal(f.remote.has(oldStoragePath), true);
            assert.equal(f.remote.has((await f.db.getWithMetadata(f.targetId)).metadata[f.field]), true);
            assert.deepEqual((await f.readFiles(f.context)).files.map(file => file.id).sort(), [f.targetId, sourceId].sort());
            assert.deepEqual(f.deletedKeys, []);
        });

        it(`${channel} ${action} preserves source bytes after an ambiguous source-record delete`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.deleteRecord = 'after';
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            assert.equal(result.sourceCleanupPending, true);
            assert.equal(f.remote.has(oldStoragePath), true);
            assert.deepEqual((await f.readFiles(f.context)).files.map(file => file.id), [f.targetId]);
        });

        it(`${channel} ${action} reports pending source cleanup without losing a completed move`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.deleteRemote = true;
            f.failures.cache = true;
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            assert.equal(result.sourceCleanupPending, true);
            assert.equal(f.remote.has(oldStoragePath), true);
            assert.equal(await f.db.getWithMetadata(sourceId), null);
            assert.deepEqual((await f.readFiles(f.context)).files.map(file => file.id), [f.targetId]);
        });

        it(`${channel} ${action} never deletes the source after an unconfirmed copy`, async () => {
            const f = await remoteFixture(channel, action);
            f.failures.copy = channel === 'S3' ? true : 207;
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 502);
            assert.equal((await response.json()).state, 'copy_failed');
            assert.equal(f.remote.has(oldStoragePath), true);
            assert.notEqual(await f.db.getWithMetadata(sourceId), null);
            assert.equal(await f.db.getWithMetadata(f.targetId), null);
            assert.deepEqual(f.deletedKeys, []);
        });
    }

    for (const action of ['move', 'rename']) {
        it(`WebDAV ${action} refuses to overwrite an unregistered destination object`, async () => {
            const f = await remoteFixture('WebDAV', action);
            f.remote.set(f.targetId, 'another object');
            const response = await f.route.onRequest(f.context);
            assert.equal(response.status, 409);
            assert.equal((await response.json()).state, 'copy_failed');
            assert.equal(f.remote.get(f.targetId), 'another object');
            assert.equal(f.remote.get(oldStoragePath), 'the stored archive bytes');
            assert.equal(await f.db.getWithMetadata(f.targetId), null);
            assert.deepEqual(f.context.backgroundTasks, []);
        });
    }
});
