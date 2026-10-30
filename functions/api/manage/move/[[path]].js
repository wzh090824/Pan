import { getDatabase } from '../../../utils/databaseAdapter.js';
import { sanitizeUploadFolder } from "../../../upload/uploadTools.js";
import { cleanPersistedMetadata } from "../../../utils/metadata/metadataSecurity.js";
import { relocateRemoteFile, finishFileMove } from '../../../utils/fileMove.js';

export async function onRequest(context) {
    const { request, params } = context;

    const url = new URL(request.url);

    // 读取目标文件夹，并进行路径安全处理
    const rawDist = url.searchParams.get('dist') || '';
    const dist = sanitizeUploadFolder(rawDist);

    // 读取folder参数，判断是否为文件夹移动请求
    const folder = url.searchParams.get('folder');
    if (folder === 'true') {
        try {
            params.path = decodeURIComponent(params.path);
            const sourceFolder = params.path.split(',').join('/').replace(/\/+$/, '');
            if (!sourceFolder || dist === sourceFolder || dist.startsWith(`${sourceFolder}/`)) {
                return new Response(JSON.stringify({
                    success: false,
                    error: 'A folder cannot be moved into itself or one of its subfolders.',
                }), { status: 400 });
            }
            // 使用队列存储需要处理的文件夹
            const folderQueue = [{
                path: sourceFolder,
                dist: dist
            }];

            const processedFiles = [];
            const failedFiles = [];
            const details = [];

            while (folderQueue.length > 0) {
                const currentFolder = folderQueue.shift();
                const curFolderName = currentFolder.path.split('/').pop();

                // 获取指定目录下的所有文件
                const listUrl = new URL('/api/manage/list', url.origin);
                listUrl.searchParams.set('count', '-1');
                listUrl.searchParams.set('dir', currentFolder.path);
                const listRequest = new Request(listUrl, {
                    headers: request.headers,
                });
                const listResponse = await fetch(listRequest);
                if (!listResponse.ok) throw new Error('Failed to list the source folder.');
                const listData = await listResponse.json();

                const files = listData.files;
                const folderDist = currentFolder.dist === '' ? curFolderName : `${currentFolder.dist}/${curFolderName}`;

                // 处理当前文件夹下的所有文件
                for (const file of files) {
                    const fileId = file.name;
                    const fileName = file.name.split('/').pop();
                    const newFileId = `${folderDist}/${fileName}`;
                    const result = await moveFile(context, fileId, newFileId);
                    if (result.success && !result.unchanged) {
                        processedFiles.push({ fileId: fileId, newFileId: newFileId });
                    } else if (!result.success) {
                        failedFiles.push(fileId);
                    }
                    if (result.state) {
                        const { metadata, status, ...detail } = result;
                        details.push({ fileId, newFileId, ...detail });
                    }
                }

                // 将子文件夹添加到队列
                const directories = listData.directories;
                for (const dir of directories) {
                    folderQueue.push({
                        path: dir,
                        dist: folderDist
                    });
                }
            }

            // 返回处理结果
            return new Response(JSON.stringify({
                success: failedFiles.length === 0,
                processed: processedFiles,
                failed: failedFiles,
                ...(details.length ? { details } : {}),
            }), { status: failedFiles.length ? 409 : 200 });

        } catch (e) {
            return new Response(JSON.stringify({
                success: false,
                error: e.message
            }), { status: 400 });
        }
    }

    // 单个文件移动处理
    try {
        // 解码params.path
        params.path = decodeURIComponent(params.path);
        const fileId = params.path.split(',').join('/');
        const fileKey = fileId.split('/').pop();
        const newFileId = dist === '' ? fileKey : `${dist}/${fileKey}`;
        const result = await moveFile(context, fileId, newFileId);
        if (!result.success) {
            const { status, metadata, ...body } = result;
            return new Response(JSON.stringify({ ...body, fileId, newFileId }), { status: status || 400 });
        }

        return new Response(JSON.stringify({
            success: true,
            fileId: fileId,
            newFileId: newFileId,
            ...(result.sourceCleanupPending ? { sourceCleanupPending: true } : {}),
        }));
    } catch (e) {
        return new Response(JSON.stringify({
            success: false,
            error: e.message
        }), { status: 400 });
    }
}

// 移动单个文件的核心函数
async function moveFile(context, fileId, newFileId) {
    try {
        const { env } = context;
        const db = getDatabase(env);

        // 读取图片信息
        const img = await db.getWithMetadata(fileId);
        if (!img || img.value === null || !img.metadata) {
            return { success: false, status: 404, error: 'File not found.' };
        }

        // 移动到当前目录是幂等操作，不能复制后再删除同一个对象。
        if (fileId === newFileId) return { success: true, unchanged: true };

        const existing = await db.getWithMetadata(newFileId);
        if (existing && existing.value !== null) {
            return { success: false, status: 409, error: 'A file with this name already exists in the destination.' };
        }

        const DirectoryPath = newFileId.split('/').slice(0, -1).join('/');
        const metadata = cleanPersistedMetadata({ ...img.metadata, Directory: DirectoryPath ? `${DirectoryPath}/` : '' });
        if (metadata.Channel === 'S3' || metadata.Channel === 'WebDAV') {
            const result = await relocateRemoteFile({ db, env, fileId, newFileId, record: img, metadata });
            if (result.destinationSaved) {
                await finishFileMove(context, fileId, newFileId, result.metadata, result.sourceRetained === true);
            }
            return result;
        }

        // 如果是R2渠道的图片，需要移动R2中对应的图片
        if (img.metadata?.Channel === 'CloudflareR2') {
            const R2DataBase = env.img_r2;

            // 获取原文件内容
            const object = await R2DataBase.get(fileId);
            if (!object) {
                throw new Error('R2 Object Not Found');
            }

            // 复制到新位置
            await R2DataBase.put(newFileId, object.body, {
                httpMetadata: object.httpMetadata,
                customMetadata: object.customMetadata,
            });

            // 在目标元数据成功保存后才删除源对象。
        }

        // 旧版 Telegram 渠道和 Telegraph 渠道不支持移动
        if (img.metadata?.Channel === 'Telegram' || img.metadata?.Channel === undefined) {
            throw new Error('Unsupported Channel');
        }

        // 更新KV存储
        await db.put(newFileId, img.value, { metadata });
        if (img.metadata.Channel === 'CloudflareR2') await env.img_r2.delete(fileId);
        await db.delete(fileId);
        await finishFileMove(context, fileId, newFileId, metadata);

        return { success: true };
    } catch (e) {
        console.error('Move file failed:', e);
        return { success: false, status: 400, error: e.message || 'Move file failed.' };
    }
}
