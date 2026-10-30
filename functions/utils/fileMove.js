import { CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client } from './storage/s3Client.js';
import { WebDAVAPI } from './storage/webdavAPI.js';
import { resolveS3Credentials, resolveWebDAVCredentials } from './metadata/channelCredentials.js';
import { addFileToIndex, moveFileInIndex } from './indexManager.js';
import { purgeCFCache, purgeRandomFileListCache, purgePublicFileListCache } from './purgeCache.js';

function encodePathSegment(value) {
    return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function copyRemoteFile(db, env, record, newFileId) {
    if (record.metadata.Channel === 'S3') {
        const credentials = await resolveS3Credentials(db, env, record.metadata);
        if (!credentials.bucketName || !credentials.key) throw new Error('Missing S3 file configuration');
        const client = createS3Client(credentials);
        // CopyObject has no atomic destination If-None-Match. A fresh random key
        // avoids replacing an unrelated object; the logical filename stays in KV/D1.
        const newKey = `pan-moves/${crypto.randomUUID()}/${newFileId.split('/').pop()}`;
        const copySource = `/${encodePathSegment(credentials.bucketName)}/${credentials.key.split('/').map(encodePathSegment).join('/')}`;
        await client.send(new CopyObjectCommand({ Bucket: credentials.bucketName, CopySource: copySource, Key: newKey }));
        return {
            field: 'S3FileKey', path: newKey,
            cleanupSource: () => client.send(new DeleteObjectCommand({ Bucket: credentials.bucketName, Key: credentials.key })),
        };
    }

    const credentials = await resolveWebDAVCredentials(db, env, record.metadata);
    if (!credentials.baseUrl || !credentials.filePath) throw new Error('Missing WebDAV file configuration');
    const api = new WebDAVAPI(credentials);
    const sourceUrl = api.buildObjectUrl(credentials.filePath);
    const targetUrl = api.buildObjectUrl(newFileId);
    // A historical storage path may already equal the new logical path.
    if (sourceUrl === targetUrl) {
        return { field: 'WebDAVFilePath', path: credentials.filePath, cleanupSource: async () => {} };
    }

    await api.ensureDirectory(newFileId);
    const response = await fetch(sourceUrl, {
        method: 'COPY',
        redirect: 'manual',
        headers: api.getRequestHeaders({ Destination: targetUrl, Overwrite: 'F' }),
    });
    await response.body?.cancel();
    if (response.status !== 201) {
        const error = new Error('WebDAV copy did not create a new file');
        error.status = response.status === 412 ? 409 : 502;
        throw error;
    }
    return {
        field: 'WebDAVFilePath', path: newFileId,
        // Do not follow a 303 or treat a 207 multistatus as a successful delete.
        async cleanupSource() {
            const deleted = await fetch(sourceUrl, { method: 'DELETE', redirect: 'manual', headers: api.getRequestHeaders() });
            await deleted.body?.cancel();
            if (![200, 204, 404].includes(deleted.status)) throw new Error('WebDAV source cleanup failed');
        },
    };
}

/** Copy before publishing the destination. Never remove source bytes while its
 * database record might still be live. Uncertain failures retain extra copies. */
export async function relocateRemoteFile({ db, env, fileId, newFileId, record, metadata }) {
    let copied;
    try {
        copied = await copyRemoteFile(db, env, record, newFileId);
    } catch (error) {
        return {
            success: false, status: error.status || 502, state: 'copy_failed', sourceRetained: true,
            error: error.status === 409 ? 'A file already exists at the remote destination.' : 'Remote file copy failed. The source file was retained.',
        };
    }

    metadata = { ...metadata, [copied.field]: copied.path };
    try {
        await db.put(newFileId, record.value, { metadata });
    } catch {
        // A timeout can happen after the write committed. Only proceed when the
        // exact new storage pointer is visible; a failed/stale read proves nothing.
        let target;
        try { target = await db.getWithMetadata(newFileId); } catch { /* unknown */ }
        if (!target || target.value !== record.value || target.metadata?.[copied.field] !== copied.path) {
            return {
                success: false, status: 503, state: 'destination_unconfirmed', sourceRetained: true,
                destinationCleanupPending: true, metadata,
                destinationStorage: { field: copied.field, path: copied.path },
                error: 'Destination metadata could not be confirmed. The source file and remote copy were retained.',
            };
        }
    }

    try {
        await db.delete(fileId);
    } catch {
        // Keep both indexed records when the source deletion is unconfirmed.
        // This also covers deletion that succeeded before a transport error.
        let source;
        try { source = await db.getWithMetadata(fileId); } catch { source = record; }
        if (source && source.value !== null) {
            return {
                success: false, status: 409, state: 'copied', sourceRetained: true,
                destinationSaved: true, metadata,
                error: 'The destination is saved, but the source record could not be removed. Both files were retained.',
            };
        }
        // A missing record after a failed delete can also be an eventually
        // consistent read. Do not destroy source bytes based on that observation.
        return {
            success: true, state: 'moved', destinationSaved: true, metadata,
            sourceCleanupPending: true,
        };
    }

    let sourceCleanupPending = false;
    try { await copied.cleanupSource(); } catch { sourceCleanupPending = true; }
    return {
        success: true, state: 'moved', destinationSaved: true, metadata,
        ...(sourceCleanupPending ? { sourceCleanupPending: true } : {}),
    };
}

/** Index a committed move (or both records after a partial move) before doing
 * best-effort cache invalidation. Cache failures cannot change the outcome. */
export async function finishFileMove(context, fileId, newFileId, metadata, sourceRetained = false) {
    const indexTask = Promise.resolve().then(() => sourceRetained
        ? addFileToIndex(context, newFileId, metadata)
        : moveFileInIndex(context, fileId, newFileId, metadata));
    context.waitUntil(indexTask);

    const url = new URL(context.request.url);
    const sourceFolder = fileId.split('/').slice(0, -1).join('/');
    const targetFolder = newFileId.split('/').slice(0, -1).join('/');
    const tasks = [
        () => purgeCFCache(context.env, `${url.origin}/file/${fileId}`),
        () => purgeRandomFileListCache(url.origin, sourceFolder, targetFolder),
        () => purgePublicFileListCache(url.origin, sourceFolder, targetFolder),
    ];
    const results = await Promise.allSettled(tasks.map(task => Promise.resolve().then(task)));
    if (results.some(result => result.status === 'rejected')) console.warn('Some file move caches could not be invalidated.');
}
