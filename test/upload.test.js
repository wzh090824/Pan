import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import * as responses from '../functions/utils/apiResponse.js';
import { png } from './helpers/files.js';

describe('upload', () => {
    let db, tools, mocks, storage, waits;

    beforeEach(async () => {
        db = memoryDatabase();
        storage = {};
        waits = [];
        tools = await loadFunction('functions/upload/uploadTools.js', { getDatabase: () => db });
        const { UnauthorizedResponse } = await loadFunction('functions/utils/auth/userAuth.js');
        mocks = {
            ...tools,
            ...responses,
            getDatabase: () => db,
            checkDatabaseConfig: () => ({ usingD1: false }),
            fetchSecurityConfig: async () => ({ upload: { moderate: { enabled: false } } }),
            fetchUploadConfig: async () => ({
                cfr2: { channels: [{ name: 'mock' }] },
                telegram: { channels: [{ name: 'mock', botToken: 'mock', chatId: 'mock' }], loadBalance: { enabled: false } },
                s3: { channels: [{ name: 'mock', bucketName: 'mock' }], loadBalance: { enabled: false } },
                webdav: { channels: [{ name: 'mock', baseUrl: 'https://storage.invalid' }] },
                huggingface: { channels: [{ name: 'mock', token: 'mock', repo: 'mock/repo', isPrivate: true }] },
            }),
            fetchPageConfig: async () => ({ config: [] }),
            userAuthCheck: async () => true,
            UnauthorizedResponse,
            isBlockedUploadIp: async () => false,
            getIPAddress: async () => '',
            getUploadIp: () => '',
            moderateContent: async () => 'None',
            endUpload: async () => {},
            createS3Client: () => ({ async send(command) {
                if (command.kind === 'put' || command.kind === 'create') storage.contentType = command.input.ContentType;
                return { UploadId: 'multipart', ETag: 'etag' };
            } }),
            PutObjectCommand: class { constructor(input) { this.kind = 'put'; this.input = input; } },
            CreateMultipartUploadCommand: class { constructor(input) { this.kind = 'create'; this.input = input; } },
            UploadPartCommand: class { constructor(input) { this.kind = 'part'; this.input = input; } },
            CompleteMultipartUploadCommand: class { constructor(input) { this.kind = 'complete'; this.input = input; } },
            TelegramAPI: class {
                async sendFile(file, chat, method) { storage.method = method; storage.fileName = file.name; return {}; }
                getFileInfo() { return { file_id: 'mock-id', file_size: 24 }; }
                async getFilePath() { return 'mock-path'; }
            },
            WebDAVAPI: class { async putFile(id, file, type) { storage.contentType = type; } },
            HuggingFaceAPI: class {
                async getLfsUploadInfo() { return {}; }
                async commitLfsFile() { return {}; }
            },
        };
    });

    function context(url, body) {
        return {
            request: new Request(url, { method: 'POST', body }),
            url: new URL(url),
            env: { img_r2: {
                async put(id, file, options) { storage.contentType = options.httpMetadata.contentType; },
                async createMultipartUpload(id, options) { storage.contentType = options.httpMetadata.contentType; return { uploadId: 'multipart' }; },
                resumeMultipartUpload() { return { async uploadPart() { return { etag: 'etag' }; }, async complete() {} }; },
            } },
            waitUntil(promise) { waits.push(promise); },
            securityConfig: { upload: { moderate: { enabled: false } } },
        };
    }

    it('requires upload permission before parsing a file or writing to storage', async () => {
        const route = await loadFunction('functions/upload/index.js', {
            ...mocks,
            userAuthCheck: async (env, url, request, permission) => {
                assert.equal(permission, 'upload');
                return false;
            },
        });
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2'));
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.equal(db.records.size, 0);
        assert.deepEqual(storage, {});
    });

    it('blocks forbidden upload IPs before parsing or storing a file', async () => {
        const route = await loadFunction('functions/upload/index.js', { ...mocks, isBlockedUploadIp: async () => true });
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2'));
        assert.equal(response.status, 403);
        assert.equal(db.records.size, 0);
        assert.deepEqual(storage, {});
    });

    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
        it(`rejects ${method} ordinary uploads before parsing a body or querying IP location`, async () => {
            const route = await loadFunction('functions/upload/index.js', {
                ...mocks,
                getIPAddress: () => assert.fail('Invalid requests must not query IP location'),
            });
            const ctx = context('https://test/upload?uploadChannel=cfr2');
            ctx.request = new Request(ctx.url, { method });
            ctx.request.formData = () => assert.fail('Unsupported methods must not parse a body');

            const response = await route.onRequest(ctx);
            assert.equal(response.status, 405);
            assert.equal(response.headers.get('Allow'), 'POST, OPTIONS');
            assert.match(await response.text(), /POST/);
            assert.equal(db.records.size, 0);
            assert.deepEqual(storage, {});
            assert.equal(waits.length, 0);
        });
    }

    for (const [label, request, expectedMessage] of [
        ['missing body', () => new Request('https://test/upload', { method: 'POST' }), /multipart\/form-data/],
        ['JSON body', () => new Request('https://test/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), /multipart\/form-data/],
        ['malformed multipart', () => new Request('https://test/upload', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=pan-upload' }, body: 'invalid multipart body' }), /multipart/],
        ['missing multipart boundary', () => new Request('https://test/upload', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data' }, body: 'invalid multipart body' }), /multipart/],
        ['missing file', () => {
            const form = new FormData();
            form.set('description', 'a file was not selected');
            return new Request('https://test/upload', { method: 'POST', body: form });
        }, /file/],
        ['text file field', () => {
            const form = new FormData();
            form.set('file', 'archive.zip');
            return new Request('https://test/upload', { method: 'POST', body: form });
        }, /file/],
        ['empty filename', () => {
            const form = new FormData();
            form.set('file', new File(['content'], ' '));
            return new Request('https://test/upload', { method: 'POST', body: form });
        }, /filename/],
    ]) {
        it(`returns 400 for ${label} before querying IP location or writing storage`, async () => {
            const route = await loadFunction('functions/upload/index.js', {
                ...mocks,
                getIPAddress: () => assert.fail('Invalid requests must not query IP location'),
            });
            const ctx = context('https://test/upload?uploadChannel=cfr2');
            ctx.request = request();

            const response = await route.onRequest(ctx);
            assert.equal(response.status, 400);
            assert.match(await response.text(), expectedMessage);
            assert.equal(db.records.size, 0);
            assert.deepEqual(storage, {});
            assert.equal(waits.length, 0);
        });
    }

    it('accepts a zero-byte file with an original filename', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        const form = new FormData();
        form.set('file', new File([], 'empty.txt', { type: 'text/plain' }));
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=origin', form));
        assert.equal(response.status, 200, await response.clone().text());
        const [{ src }] = await response.json();
        const record = await db.getWithMetadata(src.slice('/file/'.length));
        assert.equal(record.metadata.FileName, 'empty.txt');
        assert.equal(record.metadata.FileSizeBytes, 0);
        assert.equal(storage.contentType, 'text/plain');
        await Promise.all(waits);
    });

    it('keeps cleanup and multipart control requests independent of ordinary file validation', async () => {
        const handled = [];
        const route = await loadFunction('functions/upload/index.js', {
            ...mocks,
            handleCleanupRequest: async (ctx, uploadId, totalChunks) => {
                handled.push(['cleanup', ctx.request.method, uploadId, totalChunks]);
                return new Response('cleanup');
            },
            initializeChunkedUpload: async () => { handled.push(['init']); return new Response('init'); },
            handleChunkUpload: async () => { handled.push(['chunk']); return new Response('chunk'); },
            handleChunkMerge: async () => { handled.push(['merge']); return new Response('merge'); },
        });
        const cleanup = context('https://test/upload?cleanup=true&uploadId=session&totalChunks=2');
        cleanup.request = new Request(cleanup.url);
        assert.equal(await (await route.onRequest(cleanup)).text(), 'cleanup');
        assert.equal(await (await route.onRequest(context('https://test/upload?initChunked=true'))).text(), 'init');
        assert.equal(await (await route.onRequest(context('https://test/upload?chunked=true'))).text(), 'chunk');
        assert.equal(await (await route.onRequest(context('https://test/upload?chunked=true&merge=true'))).text(), 'merge');
        assert.deepEqual(handled, [['cleanup', 'GET', 'session', 2], ['init'], ['chunk'], ['merge']]);
    });

    it('sanitizes destination directories and avoids overwriting duplicate original filenames', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        await db.put('_/photos/photo.png', 'existing', { metadata: { FileName: 'keep.png' } });
        const form = new FormData();
        form.set('file', new File([png()], 'photo.png', { type: 'image/png' }));
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=origin&uploadFolder=..%2Fphotos%2F%2F', form));
        assert.equal(response.status, 200);
        assert.equal(decodeURI((await response.json())[0].src), '/file/_/photos/photo(1).png');
        const record = await db.getWithMetadata('_/photos/photo(1).png');
        assert.equal(record.metadata.Directory, '_/photos/');
        assert.equal(record.metadata.FileName, 'photo.png');
        assert.equal(record.metadata.FileSizeBytes, png().length);
        assert.equal(await db.get('_/photos/photo.png'), 'existing');
        await Promise.all(waits);
    });

    it('uploads literal percent signs, Chinese names and emoji without URI decoding errors', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        for (const [name, expectedId] of [
            ['100%.zip', '100_.zip'], ['报告📦%20.zip', '报告📦_20.zip'],
            ['bad%E4.zip', 'bad_E4.zip'], ['literal%2Fname.txt', 'literal_2Fname.txt'],
        ]) {
            const form = new FormData();
            form.set('file', new File(['file content'], name));
            const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=origin', form));
            assert.equal(response.status, 200, name);
            const [{ src }] = await response.json();
            assert.equal(decodeURI(src), `/file/${expectedId}`);
            const record = await db.getWithMetadata(expectedId);
            assert.equal(record.metadata.FileName, name);
        }
        await Promise.all(waits);
    });

    it('keeps inferred and explicit upload directories consistent with IDs and display names', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        for (const [name, query, expectedId, expectedName, expectedDirectory] of [
            ['资料/report.txt', '', '资料/report.txt', 'report.txt', '资料/'],
            ['资料\\报告📦.txt', '', '资料/报告📦.txt', '报告📦.txt', '资料/'],
            ['ignored/report.txt', '&uploadFolder=destination', 'destination/report.txt', 'report.txt', 'destination/'],
            ['report\nname.txt', '&uploadFolder=a%5C.%5Cb%00', 'a/_/b_/report_name.txt', 'report_name.txt', 'a/_/b_/'],
        ]) {
            const form = new FormData();
            form.set('file', new File(['content'], name, { type: 'text/plain' }));
            const response = await route.onRequest(context(`https://test/upload?uploadChannel=cfr2&uploadNameType=origin${query}`, form));
            assert.equal(response.status, 200, name);
            const [{ src }] = await response.json();
            assert.equal(decodeURI(src), `/file/${expectedId}`);
            const record = await db.getWithMetadata(expectedId);
            assert.equal(record.metadata.FileName, expectedName);
            assert.equal(record.metadata.Directory, expectedDirectory);
        }
        await Promise.all(waits);
    });

    it('keeps storage basenames safe and appends collision numbers to extensionless names', async () => {
        for (const [input, expected] of [
            ['folder\\readme.txt', 'readme.txt'], ['name\0.txt', 'name_.txt'],
            ['..', 'file'], ['.', 'file'], ['folder/', 'file'],
        ]) assert.equal(tools.sanitizeFileName(input), expected);
        const ctx = context('https://test/upload?uploadNameType=origin');
        for (const name of ['README', '.env']) {
            await db.put(name, 'existing');
            assert.equal(await tools.buildUniqueFileId(ctx, name), `${name}(1)`);
            assert.equal(await db.get(name), 'existing');
        }
    });

    it('keeps unknown file extensions in generated storage links', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        const form = new FormData();
        form.set('file', new File([png()], 'model.ctex', { type: 'application/octet-stream' }));
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=short', form));
        assert.equal(response.status, 200);
        const [{ src }] = await response.json();
        const fileId = decodeURI(src.slice('/file/'.length));
        assert.match(fileId, /^[A-Za-z0-9]{8}\.ctex$/);
        assert.equal((await db.getWithMetadata(fileId)).metadata.FileName, 'model.ctex');
        assert.equal((await db.getWithMetadata(fileId)).metadata.FileType, 'application/octet-stream');
        await Promise.all(waits);
    });

    for (const channel of ['cfr2', 's3', 'webdav']) {
        for (const [type, expected] of [['application/octet-stream; charset=binary', 'image/png'], ['application/pdf; name=Test', 'application/pdf; name=test']]) {
            it(`stores consistent metadata and upstream headers for ${channel}: ${type}`, async () => {
                const route = await loadFunction('functions/upload/index.js', mocks);
                const form = new FormData();
                form.append('file', new File([png()], 'photo.PNG', { type }));
                const response = await route.onRequest(context(`https://test/upload?uploadChannel=${channel}&autoRetry=false`, form));
                assert.equal(response.status, 200, await response.clone().text());
                const [{ src }] = await response.json();
                const record = await db.getWithMetadata(src.slice('/file/'.length));
                assert.equal(record.metadata.FileType, expected);
                assert.equal(storage.contentType, expected);
                if (expected === 'image/png') assert.deepEqual([record.metadata.Width, record.metadata.Height], [400, 200]);
                else assert.equal(record.metadata.Width, undefined);
                await Promise.all(waits);
            });
        }
    }

    it('retains Telegram special-format routing and serverCompress=false', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        for (const [name, type, query, method] of [
            ['photo.png', 'image/png', '', 'sendPhoto'],
            ['photo.png', 'application/octet-stream', '&serverCompress=false', 'sendDocument'],
            ['photo.svg', 'image/svg+xml; charset=utf-8', '', 'sendDocument'],
            ['photo.ico', 'image/x-icon', '', 'sendDocument'],
            ['photo.GIF', 'image/gif; charset=binary', '', 'sendAnimation'],
            ['photo.WEBP', 'image/webp', '', 'sendAnimation'],
        ]) {
            const form = new FormData();
            form.append('file', new File([png()], name, { type }));
            const response = await route.onRequest(context(`https://test/upload?uploadChannel=telegram&autoRetry=false${query}`, form));
            assert.equal(response.status, 200);
            assert.equal(storage.method, method);
            if (method === 'sendAnimation') assert.equal(storage.fileName.endsWith('.jpeg'), true);
        }
        await Promise.all(waits);
    });

    for (const [channel, fileType, expected, originalFileName = 'photo.png'] of [
        ['cfr2', 'application/octet-stream; charset=binary', 'image/png'],
        ['s3', 'application/octet-stream; charset=binary', 'image/png'],
        ['cfr2', 'application/pdf', 'application/pdf'],
        ['s3', 'application/pdf', 'application/pdf'],
        ['cfr2', 'text/plain\r\nX-Injected: yes', 'image/png'],
        ['s3', 'application/pdf; name=中文', 'image/png'],
        ['cfr2', 'application/zip', 'application/zip', '资料\\报告📦100%.zip'],
    ]) {
        it(`normalizes ${channel} chunk session, multipart headers and merged metadata: ${fileType}`, async () => {
            const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks, {
                // The existing route leaves its timeout scheduled after a successful
                // upload. Do not keep the test process alive for that timeout.
                setTimeout: (...args) => setTimeout(...args).unref(),
            });
            const form = new FormData();
            form.set('originalFileName', originalFileName);
            form.set('originalFileType', fileType);
            form.set('totalChunks', '1');
            const uploadContext = context(`https://test/upload?uploadChannel=${channel}`, form);
            uploadContext.uploadConfig = await mocks.fetchUploadConfig();
            const initialized = await chunk.initializeChunkedUpload(uploadContext);
            assert.equal(initialized.status, 200);
            const { uploadId } = await initialized.json();
            const session = JSON.parse(await db.get(`upload_session_${uploadId}`));
            assert.equal(session.originalFileType, expected);
            assert.equal(session.originalFileName, originalFileName.split(/[\\/]/).pop());

            const partForm = new FormData();
            for (const [key, value] of form.entries()) partForm.set(key, value);
            partForm.set('uploadId', uploadId);
            partForm.set('chunkIndex', '0');
            partForm.set('file', new File([png()], 'part'));
            uploadContext.request = new Request(uploadContext.url, { method: 'POST', body: partForm });
            const uploaded = await chunk.handleChunkUpload(uploadContext);
            assert.equal(uploaded.status, 200);
            assert.equal(storage.contentType, expected);
            assert.equal((await db.getWithMetadata(`chunk_${uploadId}_000`)).metadata.status, 'completed');

            const merge = await loadFunction('functions/upload/chunkMerge.js', { ...mocks, ...chunk });
            const mergeForm = new FormData();
            mergeForm.set('originalFileName', originalFileName);
            mergeForm.set('uploadId', uploadId);
            mergeForm.set('totalChunks', '1');
            // No MIME in merge request: reuse the type stored in the session.
            uploadContext.request = new Request(uploadContext.url, { method: 'POST', body: mergeForm });
            const merged = await merge.handleChunkMerge(uploadContext);
            assert.equal(merged.status, 200, await merged.clone().text());
            const [{ src }] = await merged.json();
            const metadata = (await db.getWithMetadata(src.slice('/file/'.length))).metadata;
            assert.equal(metadata.FileType, expected);
            assert.equal(metadata.FileSizeBytes, 24);
            assert.equal(metadata.FileName, originalFileName.split(/[\\/]/).pop());
            if (originalFileName.includes('\\')) {
                assert.ok(src.startsWith('/file/资料/'));
                assert.ok(src.endsWith('_报告📦100_.zip'));
                assert.equal(metadata.Directory, '资料/');
            }
            await Promise.all(waits);
        });
    }

    for (const [stage, module, handler] of [
        ['init', 'chunkUpload', 'initializeChunkedUpload'],
        ['chunk', 'chunkUpload', 'handleChunkUpload'],
        ['merge', 'chunkMerge', 'handleChunkMerge'],
    ]) {
        function chunkForm() {
            const form = new FormData();
            form.set('originalFileName', 'photo.png');
            form.set('originalFileType', 'image/png');
            form.set('totalChunks', '2');
            form.set('uploadId', 'upload_session');
            form.set('chunkIndex', '0');
            form.set('file', new File([png()], 'part'));
            return form;
        }

        it(`rejects malformed ${stage} multipart requests before accessing a session`, async () => {
            const route = await loadFunction(`functions/upload/${module}.js`, {
                ...mocks,
                getDatabase: () => assert.fail('Invalid input must not access a database'),
            });
            for (const [options, status] of [
                [{ method: 'GET' }, 405],
                [{ method: 'POST', body: '{}' }, 400],
                [{ method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=pan' }, body: 'bad body' }, 400],
            ]) {
                const ctx = context('https://test/upload?uploadChannel=cfr2');
                ctx.request = new Request(ctx.url, options);
                assert.equal((await route[handler](ctx)).status, status);
                assert.equal(waits.length, 0);
                assert.deepEqual(storage, {});
            }
        });

        it(`validates ${stage} integer counts and text fields without side effects`, async () => {
            const route = await loadFunction(`functions/upload/${module}.js`, {
                ...mocks,
                getDatabase: () => assert.fail('Invalid input must not access a database'),
            });
            const invalidFields = [
                ...['0', '-1', '2.5', '2junk', '1e3', '10001', '9007199254740992', ''].map(value => ['totalChunks', value]),
                ['originalFileName', new File(['text'], 'field')], ['originalFileName', ''],
                ['originalFileName', '..'], ['originalFileName', 'folder/'],
                ['originalFileType', new File(['type'], 'field')],
            ];
            if (stage !== 'init') invalidFields.push(['uploadId', '../unsafe'], ['uploadId', new File(['id'], 'field')]);
            if (stage === 'chunk') invalidFields.push(
                ...['NaN', '-1', '2', '0junk', '0.5', '', '999999999999999999'].map(value => ['chunkIndex', value]),
                ['file', 'not a file'],
            );
            for (const [field, value] of invalidFields) {
                const form = chunkForm();
                form.set(field, value);
                const response = await route[handler](context('https://test/upload?uploadChannel=cfr2', form));
                assert.equal(response.status, 400, `${stage}: ${field}=${String(value)}`);
                assert.equal(db.records.size, 0);
                assert.equal(waits.length, 0);
                assert.deepEqual(storage, {});
            }
        });

        if (stage !== 'init') {
            it(`rejects ${stage} session mismatches without changing or cleaning an active upload`, async () => {
                const sessionKey = 'upload_session_upload_session';
                const saved = JSON.stringify({
                    originalFileName: 'photo.png', originalFileType: 'image/png', totalChunks: 2,
                    uploadChannel: 'cfr2', channelName: '', uploadFolder: 'images', expiresAt: Date.now() + 60000,
                });
                await db.put(sessionKey, saved);
                const route = await loadFunction(`functions/upload/${module}.js`, {
                    ...mocks,
                    checkChunkUploadStatuses: () => assert.fail('Mismatched input must not begin merging'),
                    cleanupChunkData: () => assert.fail('Mismatched input must not delete chunk data'),
                    cleanupUploadSession: () => assert.fail('Mismatched input must not delete the session'),
                });
                for (const [field, value, query = 'uploadChannel=cfr2'] of [
                    ['originalFileName', 'other.png'], ['totalChunks', '3'], ['originalFileType', 'application/pdf'],
                    [null, null, 'uploadChannel=s3'], [null, null, 'uploadChannel=cfr2&channelName=another'],
                    [null, null, 'uploadChannel=cfr2&uploadFolder=other'],
                ]) {
                    const form = chunkForm();
                    if (field) form.set(field, value);
                    const response = await route[handler](context(`https://test/upload?${query}`, form));
                    assert.equal(response.status, 400, `${stage}: ${field || query}`);
                    assert.equal(await db.get(sessionKey), saved);
                    assert.equal(db.records.size, 1);
                    assert.equal(waits.length, 0);
                    assert.deepEqual(storage, {});
                }
                await db.put(sessionKey, '{broken session');
                assert.equal((await route[handler](context('https://test/upload?uploadChannel=cfr2', chunkForm()))).status, 400);
                assert.equal(await db.get(sessionKey), '{broken session');
                assert.equal(waits.length, 0);
            });
        }
    }

    it('accepts absent MIME at chunk initialization and keeps required filename validation', async () => {
        const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks);
        const form = new FormData();
        form.set('originalFileName', 'photo.png');
        form.set('totalChunks', '1');
        const ctx = context('https://test/upload?uploadChannel=cfr2', form);
        const initialized = await chunk.initializeChunkedUpload(ctx);
        const { uploadId } = await initialized.json();
        assert.equal(JSON.parse(await db.get(`upload_session_${uploadId}`)).originalFileType, 'image/png');
        form.delete('originalFileName');
        assert.equal((await chunk.initializeChunkedUpload(context('https://test/upload', form))).status, 400);
    });

    it('normalizes HuggingFace direct-upload naming and committed metadata', async () => {
        let namedType;
        const getUrl = await loadFunction('functions/upload/huggingface/getUploadUrl.js', {
            ...mocks,
            buildUniqueFileId: async (ctx, name, type) => { namedType = type; return name; },
        });
        const body = { fileSize: 24, fileName: 'photo.png', fileType: 'application/octet-stream; charset=binary', sha256: 'mock', fileSample: 'mock' };
        const initialized = await getUrl.onRequestPost(context('https://test/upload/huggingface/getUploadUrl', JSON.stringify(body)));
        assert.equal(initialized.status, 200, await initialized.clone().text());
        assert.equal(namedType, 'image/png');
        const { fullId, filePath } = await initialized.json();
        const commit = await loadFunction('functions/upload/huggingface/commitUpload.js', mocks);
        const response = await commit.onRequestPost(context('https://test/upload/huggingface/commitUpload', JSON.stringify({ ...body, fullId, filePath })));
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal((await db.getWithMetadata(fullId)).metadata.FileType, 'image/png');
        await Promise.all(waits);
    });

});
