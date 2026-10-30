/**
 * A small R2-compatible object store backed by the existing D1 database.
 *
 * It is used only when no native R2 binding is present. Object data is split
 * into bounded BLOB rows so arbitrary binary files can be stored without
 * depending on a payment method for R2. Native R2 remains preferred whenever
 * `env.img_r2` exists.
 */

export const D1_OBJECT_CHUNK_SIZE = 512 * 1024;

const encoder = new TextEncoder();

function randomId(prefix) {
    const value = globalThis.crypto?.randomUUID
        ? globalThis.crypto.randomUUID().replaceAll('-', '')
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    return `${prefix}_${value}`;
}

function toUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (typeof value === 'string') return encoder.encode(value);
    if (Array.isArray(value)) return Uint8Array.from(value);
    throw new TypeError('D1 object data must be binary or a UTF-8 string.');
}

async function* splitSource(value) {
    if (value instanceof Blob) {
        for (let offset = 0; offset < value.size; offset += D1_OBJECT_CHUNK_SIZE) {
            const end = Math.min(value.size, offset + D1_OBJECT_CHUNK_SIZE);
            yield new Uint8Array(await value.slice(offset, end).arrayBuffer());
        }
        return;
    }

    if (value && typeof value.getReader === 'function') {
        const reader = value.getReader();
        let pending = new Uint8Array(0);
        try {
            while (true) {
                const { done, value: nextValue } = await reader.read();
                if (done) break;
                const next = toUint8Array(nextValue);
                if (!next.byteLength) continue;

                const joined = new Uint8Array(pending.byteLength + next.byteLength);
                joined.set(pending);
                joined.set(next, pending.byteLength);
                pending = joined;

                while (pending.byteLength >= D1_OBJECT_CHUNK_SIZE) {
                    yield pending.slice(0, D1_OBJECT_CHUNK_SIZE);
                    pending = pending.slice(D1_OBJECT_CHUNK_SIZE);
                }
            }
        } finally {
            reader.releaseLock();
        }
        if (pending.byteLength) yield pending;
        return;
    }

    const bytes = toUint8Array(value);
    for (let offset = 0; offset < bytes.byteLength; offset += D1_OBJECT_CHUNK_SIZE) {
        yield bytes.slice(offset, Math.min(bytes.byteLength, offset + D1_OBJECT_CHUNK_SIZE));
    }
}

function normalizeHttpMetadata(options = {}) {
    const httpMetadata = options.httpMetadata || {};
    return {
        contentType: httpMetadata.contentType || options.contentType || 'application/octet-stream',
        contentLanguage: httpMetadata.contentLanguage || options.contentLanguage || '',
        contentDisposition: httpMetadata.contentDisposition || options.contentDisposition || '',
        contentEncoding: httpMetadata.contentEncoding || options.contentEncoding || '',
        cacheControl: httpMetadata.cacheControl || options.cacheControl || '',
    };
}

function makeObject(row) {
    const metadata = {
        contentType: row.content_type || 'application/octet-stream',
        contentLanguage: row.content_language || '',
        contentDisposition: row.content_disposition || '',
        contentEncoding: row.content_encoding || '',
        cacheControl: row.cache_control || '',
    };
    return {
        key: row.object_key,
        size: Number(row.size),
        etag: row.etag || '',
        httpEtag: row.etag ? `"${row.etag}"` : '',
        uploaded: new Date(Number(row.uploaded_at) || Date.now()),
        httpMetadata: metadata,
        customMetadata: {},
        writeHttpMetadata(headers) {
            if (metadata.contentType) headers.set('Content-Type', metadata.contentType);
            if (metadata.contentLanguage) headers.set('Content-Language', metadata.contentLanguage);
            if (metadata.contentDisposition) headers.set('Content-Disposition', metadata.contentDisposition);
            if (metadata.contentEncoding) headers.set('Content-Encoding', metadata.contentEncoding);
            if (metadata.cacheControl) headers.set('Cache-Control', metadata.cacheControl);
        },
    };
}

function createObjectBody(d1, key, offset, length) {
    let position = 0;
    return new ReadableStream({
        async pull(controller) {
            if (position >= length) {
                controller.close();
                return;
            }

            const absoluteStart = offset + position;
            const chunkIndex = Math.floor(absoluteStart / D1_OBJECT_CHUNK_SIZE);
            const withinChunk = absoluteStart % D1_OBJECT_CHUNK_SIZE;
            const row = await d1.prepare(
                'SELECT data FROM d1_object_chunks WHERE object_key = ? AND chunk_index = ?'
            ).bind(key, chunkIndex).first();

            if (!row?.data) {
                controller.error(new Error(`D1 object chunk ${chunkIndex} is missing.`));
                return;
            }

            const bytes = toUint8Array(row.data);
            const available = Math.max(0, bytes.byteLength - withinChunk);
            const take = Math.min(remaining(controller), available);
            if (take <= 0) {
                controller.error(new Error(`D1 object chunk ${chunkIndex} is truncated.`));
                return;
            }

            controller.enqueue(bytes.slice(withinChunk, withinChunk + take));
            position += take;

            function remaining() {
                return length - position;
            }
        },
    });
}

class D1MultipartUpload {
    constructor(adapter, key, uploadId) {
        this.adapter = adapter;
        this.key = key;
        this.uploadId = uploadId;
    }

    async uploadPart(partNumber, value) {
        if (!Number.isSafeInteger(partNumber) || partNumber < 1) {
            throw new RangeError('Multipart part number must be a positive integer.');
        }

        let partIndex = 0;
        let size = 0;
        for await (const bytes of splitSource(value)) {
            await this.adapter.d1.prepare(
                `INSERT OR REPLACE INTO d1_upload_parts
                 (upload_id, part_number, part_index, data, size)
                 VALUES (?, ?, ?, ?, ?)`
            ).bind(
                this.uploadId,
                partNumber,
                partIndex,
                bytes,
                bytes.byteLength
            ).run();
            partIndex += 1;
            size += bytes.byteLength;
        }

        return {
            partNumber,
            etag: `d1-${partNumber}-${size}`,
            size,
        };
    }

    async complete(parts = []) {
        return await this.adapter._completeMultipart(this.key, this.uploadId, parts);
    }

    async abort() {
        await this.adapter.d1.batch([
            this.adapter.d1.prepare('DELETE FROM d1_upload_parts WHERE upload_id = ?').bind(this.uploadId),
            this.adapter.d1.prepare('DELETE FROM d1_multipart_uploads WHERE upload_id = ?').bind(this.uploadId),
        ]);
    }
}

export class D1R2Adapter {
    constructor(d1) {
        if (!d1 || typeof d1.prepare !== 'function' || typeof d1.batch !== 'function') {
            throw new TypeError('A D1 binding is required for the D1 object adapter.');
        }
        this.d1 = d1;
    }

    async createMultipartUpload(key, options = {}) {
        if (!key) throw new TypeError('Object key is required.');
        const uploadId = randomId('d1u');
        const metadata = normalizeHttpMetadata(options);

        await this.d1.prepare(
            `INSERT INTO d1_multipart_uploads
             (upload_id, object_key, content_type, content_language, content_disposition,
              content_encoding, cache_control, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
            uploadId,
            String(key),
            metadata.contentType,
            metadata.contentLanguage,
            metadata.contentDisposition,
            metadata.contentEncoding,
            metadata.cacheControl,
            Date.now()
        ).run();

        return new D1MultipartUpload(this, String(key), uploadId);
    }

    resumeMultipartUpload(key, uploadId) {
        if (!key || !uploadId) throw new TypeError('Object key and upload ID are required.');
        return new D1MultipartUpload(this, String(key), String(uploadId));
    }

    async _completeMultipart(key, uploadId, parts) {
        const upload = await this.d1.prepare(
            `SELECT object_key, content_type, content_language, content_disposition,
                    content_encoding, cache_control
             FROM d1_multipart_uploads
             WHERE upload_id = ? AND object_key = ?`
        ).bind(uploadId, key).first();

        if (!upload) throw new Error('D1 multipart upload was not found.');

        const completedPartNumbers = new Set(
            (parts || []).map(part => Number(part.partNumber)).filter(Number.isSafeInteger)
        );
        const partRows = await this.d1.prepare(
            `SELECT part_number, part_index, data, size
             FROM d1_upload_parts
             WHERE upload_id = ?
             ORDER BY part_number, part_index`
        ).bind(uploadId).all();

        const rows = (partRows.results || []).filter(row =>
            completedPartNumbers.size === 0 || completedPartNumbers.has(Number(row.part_number))
        );
        const size = rows.reduce((total, row) => total + Number(row.size), 0);
        const etag = randomId('etag');
        const uploadedAt = Date.now();

        await this.d1.batch([
            this.d1.prepare('DELETE FROM d1_object_chunks WHERE object_key = ?').bind(key),
            this.d1.prepare('DELETE FROM d1_objects WHERE object_key = ?').bind(key),
            this.d1.prepare(
                `INSERT INTO d1_objects
                 (object_key, size, etag, uploaded_at, content_type, content_language,
                  content_disposition, content_encoding, cache_control)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
                key,
                size,
                etag,
                uploadedAt,
                upload.content_type,
                upload.content_language || '',
                upload.content_disposition || '',
                upload.content_encoding || '',
                upload.cache_control || ''
            ),
            this.d1.prepare(
                `INSERT INTO d1_object_chunks (object_key, chunk_index, data, size)
                 SELECT ?, ROW_NUMBER() OVER (ORDER BY part_number, part_index) - 1,
                        data, size
                 FROM d1_upload_parts
                 WHERE upload_id = ?
                 ORDER BY part_number, part_index`
            ).bind(key, uploadId),
            this.d1.prepare('DELETE FROM d1_upload_parts WHERE upload_id = ?').bind(uploadId),
            this.d1.prepare('DELETE FROM d1_multipart_uploads WHERE upload_id = ?').bind(uploadId),
        ]);

        return {
            key,
            size,
            etag,
            httpEtag: `"${etag}"`,
            uploaded: new Date(uploadedAt),
            httpMetadata: {
                contentType: upload.content_type,
                contentLanguage: upload.content_language || '',
                contentDisposition: upload.content_disposition || '',
                contentEncoding: upload.content_encoding || '',
                cacheControl: upload.cache_control || '',
            },
        };
    }

    async put(key, value, options = {}) {
        const upload = await this.createMultipartUpload(key, options);
        try {
            let partNumber = 1;
            const parts = [];
            for await (const bytes of splitSource(value)) {
                parts.push(await upload.uploadPart(partNumber, bytes));
                partNumber += 1;
            }
            return await upload.complete(parts);
        } catch (error) {
            await upload.abort().catch(() => {});
            throw error;
        }
    }

    async head(key) {
        const row = await this.d1.prepare(
            `SELECT object_key, size, etag, uploaded_at, content_type, content_language,
                    content_disposition, content_encoding, cache_control
             FROM d1_objects
             WHERE object_key = ?`
        ).bind(String(key)).first();
        return row ? makeObject(row) : null;
    }

    async get(key, options = {}) {
        const object = await this.head(key);
        if (!object) return null;

        let offset = 0;
        let length = object.size;
        if (options.range) {
            offset = Math.max(0, Number(options.range.offset) || 0);
            length = Math.max(0, Number(options.range.length) || 0);
            object.range = { offset, length };
        }

        object.body = createObjectBody(this.d1, String(key), offset, length);
        return object;
    }

    async delete(key) {
        const objectKey = String(key);
        await this.d1.batch([
            this.d1.prepare('DELETE FROM d1_object_chunks WHERE object_key = ?').bind(objectKey),
            this.d1.prepare('DELETE FROM d1_objects WHERE object_key = ?').bind(objectKey),
            this.d1.prepare(
                `DELETE FROM d1_upload_parts
                 WHERE upload_id IN (
                   SELECT upload_id FROM d1_multipart_uploads WHERE object_key = ?
                 )`
            ).bind(objectKey),
            this.d1.prepare('DELETE FROM d1_multipart_uploads WHERE object_key = ?').bind(objectKey),
        ]);
    }
}

export function createD1R2Adapter(d1) {
    return new D1R2Adapter(d1);
}
