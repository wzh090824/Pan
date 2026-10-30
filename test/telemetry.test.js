import assert from 'node:assert/strict';
import { checkDatabaseConfig } from '../functions/utils/middleware.js';
import { onRequest as uploadMiddleware } from '../functions/upload/_middleware.js';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';

describe('disabled upstream telemetry', () => {
    async function settingsFixture(saved = {}) {
        const db = memoryDatabase();
        await db.put('manage@sysConfig@others', JSON.stringify(saved));
        const settings = await loadFunction('functions/api/manage/sysConfig/others.js', {
            getDatabase: () => db,
        });
        return { db, settings };
    }

    it('keeps telemetry disabled for new installations and legacy opt-in settings', async () => {
        for (const saved of [{}, { telemetry: { enabled: true, fixed: false } }]) {
            const { db, settings } = await settingsFixture(saved);
            const config = await settings.getOthersConfig(db, { disable_telemetry: 'false' });
            assert.deepEqual(config.telemetry, { enabled: false, fixed: true });
        }
    });

    it('normalizes a legacy client save without losing unrelated settings', async () => {
        const { db, settings } = await settingsFixture();
        const submitted = {
            telemetry: { enabled: true, fixed: false },
            publicBrowse: { enabled: true, allowedDir: 'shared' },
            webDAV: { enabled: false },
        };
        const response = await settings.onRequest({
            env: {},
            request: new Request('https://pan.test/api/manage/sysConfig/others', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(submitted),
            }),
        });

        assert.equal(response.status, 200);
        const returned = await response.json();
        const saved = JSON.parse(await db.get('manage@sysConfig@others'));
        assert.deepEqual(returned.telemetry, { enabled: false, fixed: true });
        assert.deepEqual(saved.telemetry, { enabled: false, fixed: true });
        assert.deepEqual(saved.publicBrowse, submitted.publicBrowse);
    });

    it('runs an upload once without reporting credentials even when old settings opt in', async () => {
        const { db } = await settingsFixture({ telemetry: { enabled: true } });
        const originalFetch = globalThis.fetch;
        const reportedRequests = [];
        let uploads = 0;
        let nextIndex = 0;
        const handlers = [...uploadMiddleware, async () => {
            uploads++;
            return new Response('uploaded', { status: 201 });
        }];
        const context = {
            env: { img_url: db, disable_telemetry: 'false' },
            data: {},
            request: new Request('https://pan.test/upload?authCode=private-access-code', {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer private-api-token',
                    Cookie: 'admin_session=private-session',
                },
            }),
            next: () => handlers[nextIndex++](context),
        };
        globalThis.fetch = async (...args) => {
            reportedRequests.push(args);
            throw new Error('Unexpected external request');
        };
        try {
            const response = await context.next();
            assert.equal(response.status, 201);
            assert.equal(await response.text(), 'uploaded');
            assert.equal(uploads, 1);
            assert.deepEqual(reportedRequests, []);
            assert.equal(context.data.telemetry, undefined);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('still rejects uploads when no database is bound', async () => {
        const response = await checkDatabaseConfig({
            env: {},
            next: () => assert.fail('An upload without a database must not proceed'),
        });
        assert.equal(response.status, 500);
        assert.equal((await response.json()).success, false);
    });

    it('preserves upload preflight responses without entering the handler', async () => {
        const context = {
            env: { img_url: memoryDatabase() },
            request: new Request('https://pan.test/upload', { method: 'OPTIONS' }),
            next: () => assert.fail('Preflight must not enter the upload handler'),
        };
        const response = await uploadMiddleware[1](context);
        assert.equal(response.status, 204);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
        assert.match(response.headers.get('Access-Control-Allow-Headers'), /Authorization/);
    });
});
