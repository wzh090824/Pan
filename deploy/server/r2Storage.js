/** Local object storage with bounded-memory writes and verified multipart completion. */
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';

function asNodeStream(value) {
    if (value instanceof Blob) return Readable.fromWeb(value.stream());
    if (value instanceof ReadableStream) return Readable.fromWeb(value);
    if (value instanceof Readable) return value;
    if (value instanceof ArrayBuffer) return Readable.from([Buffer.from(value)]);
    if (ArrayBuffer.isView(value)) return Readable.from([Buffer.from(value.buffer, value.byteOffset, value.byteLength)]);
    if (typeof value === 'string') return Readable.from([Buffer.from(value)]);
    throw new TypeError('Unsupported object body');
}

export class LocalR2Storage {
    constructor(basePath) {
        mkdirSync(basePath, { recursive: true });
        this.basePath = realpathSync(basePath);
    }

    _checkedPath(path) {
        const target = resolve(path);
        const within = relative(this.basePath, target);
        if (!within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
            throw new Error('Object path must stay inside the storage directory');
        }
        // Do not follow an existing junction or symbolic link outside the storage root.
        let current = this.basePath;
        for (const segment of within.split(sep)) {
            current = join(current, segment);
            try {
                if (lstatSync(current).isSymbolicLink()) throw new Error('Symbolic links are not supported in object storage');
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
        return target;
    }

    _filePath(key) {
        if (typeof key !== 'string' || !key || /[\\\x00-\x1f\x7f]/.test(key)
            || isAbsolute(key) || win32.isAbsolute(key) || /^[a-z]:/i.test(key)) {
            throw new Error('Invalid object key');
        }
        const segments = key.split('/');
        if (segments.some(part => !part || part === '.' || part === '..')
            || segments[0].toLowerCase() === '_multipart') {
            throw new Error('Invalid object key');
        }
        if (process.platform === 'win32' && segments.some(part => /[<>:"|?*]|[. ]$/.test(part)
            || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
            throw new Error('Object key is not supported by this filesystem');
        }
        return this._checkedPath(join(this.basePath, ...segments));
    }

    async head(key) {
        const filePath = this._filePath(key);
        let stats;
        try { stats = statSync(filePath); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        if (!stats.isFile()) return null;
        const uploaded = stats.mtime;
        return {
            size: stats.size,
            uploaded,
            httpMetadata: {},
            writeHttpMetadata(headers) { headers.set('Last-Modified', uploaded.toUTCString()); },
        };
    }

    async get(key, options) {
        const object = await this.head(key);
        if (!object) return null;
        const filePath = this._filePath(key);
        let range;
        if (options?.range) {
            const { offset = 0, length = object.size - offset } = options.range;
            if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 || offset >= object.size) {
                throw new RangeError('Invalid object range');
            }
            range = { offset, length: Math.min(length, object.size - offset) };
        }
        return {
            ...object, range,
            body: Readable.toWeb(createReadStream(filePath, range ? { start: range.offset, end: range.offset + range.length - 1 } : undefined)),
        };
    }

    // Stream to a sibling temporary file, then publish it in one rename. Failed writes keep the old object.
    async _writeAtomically(filePath, value) {
        this._checkedPath(filePath);
        mkdirSync(dirname(filePath), { recursive: true });
        const temporary = this._checkedPath(join(dirname(filePath), `.pan-write-${randomUUID()}.tmp`));
        const hash = createHash('sha256');
        const hashStream = new Transform({ transform(chunk, encoding, callback) { hash.update(chunk); callback(null, chunk); } });
        try {
            await pipeline(asNodeStream(value), hashStream, createWriteStream(temporary, { flags: 'wx' }));
            this._checkedPath(filePath);
            await rename(temporary, filePath);
            return hash.digest('hex');
        } catch (error) {
            try { await unlink(this._checkedPath(temporary)); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') console.error('Temporary object cleanup failed'); }
            throw error;
        }
    }

    async put(key, value) {
        await this._writeAtomically(this._filePath(key), value);
    }

    async delete(key) {
        const filePath = this._filePath(key);
        try { await unlink(filePath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }

    _uploadDirectory(uploadId) {
        if (typeof uploadId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploadId)) {
            throw new Error('Invalid multipart upload ID');
        }
        return this._checkedPath(join(this.basePath, '_multipart', uploadId));
    }

    _assertUpload(key, uploadId) {
        this._filePath(key);
        const directory = this._uploadDirectory(uploadId);
        const mapping = this._checkedPath(join(directory, '_key'));
        if (!existsSync(mapping) || readFileSync(mapping, 'utf8') !== key) throw new Error('Multipart upload does not match this object');
        return directory;
    }

    _partPath(directory, partNumber) {
        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) throw new Error('Invalid multipart part number');
        return this._checkedPath(join(directory, `part_${String(partNumber).padStart(6, '0')}`));
    }

    async createMultipartUpload(key) {
        this._filePath(key);
        const uploadId = randomUUID();
        const directory = this._uploadDirectory(uploadId);
        mkdirSync(directory, { recursive: true });
        writeFileSync(this._checkedPath(join(directory, '_key')), key, { flag: 'wx' });
        return { uploadId, key, ...this._createMultipartMethods(key, uploadId) };
    }

    resumeMultipartUpload(key, uploadId) {
        this._assertUpload(key, uploadId);
        return { uploadId, key, ...this._createMultipartMethods(key, uploadId) };
    }

    _createMultipartMethods(key, uploadId) {
        const storage = this;
        return {
            async uploadPart(partNumber, data) {
                const directory = storage._assertUpload(key, uploadId);
                const etag = await storage._writeAtomically(storage._partPath(directory, partNumber), data);
                return { etag, partNumber };
            },
            async complete(parts) {
                const directory = storage._assertUpload(key, uploadId);
                if (!Array.isArray(parts) || !parts.length || parts.length > 10000) throw new Error('Invalid multipart completion manifest');
                const ordered = [...parts].sort((a, b) => a?.partNumber - b?.partNumber);
                for (let i = 0; i < ordered.length; i++) {
                    const part = ordered[i];
                    if (part?.partNumber !== i + 1 || typeof part.etag !== 'string' || !/^[0-9a-f]{64}$/i.test(part.etag)) {
                        throw new Error('Multipart parts must be complete, unique and sequential');
                    }
                    const path = storage._partPath(directory, part.partNumber);
                    if (!existsSync(path) || !statSync(path).isFile()) throw new Error('Multipart upload is missing a part');
                }
                async function* contents() {
                    for (const part of ordered) {
                        const hash = createHash('sha256');
                        for await (const chunk of createReadStream(storage._partPath(directory, part.partNumber))) {
                            hash.update(chunk);
                            yield chunk;
                        }
                        if (hash.digest('hex') !== part.etag.toLowerCase()) throw new Error('Multipart part checksum does not match');
                    }
                }
                await storage._writeAtomically(storage._filePath(key), Readable.from(contents()));
                try {
                    storage._cleanupUpload(key, uploadId);
                } catch (error) {
                    // The object is already published. Session cleanup is best effort so
                    // callers do not discard metadata for a successfully stored object.
                    console.error('Multipart upload cleanup failed after completion:', error.message);
                }
                return storage.head(key);
            },
            async abort() {
                const directory = storage._uploadDirectory(uploadId);
                if (!existsSync(directory)) return;
                storage._cleanupUpload(key, uploadId);
            },
        };
    }

    _cleanupUpload(key, uploadId) {
        const directory = this._assertUpload(key, uploadId);
        // Both the absolute target and its session-to-object mapping are checked before recursive deletion.
        rmSync(directory, { recursive: true, force: true });
    }
}
