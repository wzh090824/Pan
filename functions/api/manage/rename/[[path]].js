import { getDatabase } from '../../../utils/databaseAdapter.js';
import { sanitizeUploadFolder } from "../../../upload/uploadTools.js";
import { relocateRemoteFile, finishFileMove } from '../../../utils/fileMove.js';
import { cleanPersistedMetadataInPlace } from "../../../utils/metadata/metadataSecurity.js";
import { buildFileMetadataForManagement } from "../../../utils/metadata/metadataView.js";

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env, params } = context;

    // OPTIONS 预检请求
    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: corsHeaders,
        });
    }

    // 仅允许 POST 方法
    if (request.method !== 'POST') {
        return new Response(JSON.stringify({
            success: false,
            message: 'Method not allowed. Use POST.',
        }), {
            status: 405,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
    }

    try {
        // 从 params.path 解析 fileId（需要 decodeURIComponent 处理中文等特殊字符）
        const fileId = decodeURIComponent(params.path).split(',').join('/');

        if (!fileId) {
            return new Response(JSON.stringify({
                success: false,
                message: 'File ID is required.',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 解析请求体
        let body;
        try {
            body = await request.json();
        } catch (e) {
            return new Response(JSON.stringify({
                success: false,
                message: 'Invalid request body. Expected JSON.',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 验证请求体中包含 newFileId
        if (!body || typeof body.newFileId !== 'string' || !body.newFileId.trim()) {
            return new Response(JSON.stringify({
                success: false,
                message: 'newFileId is required and must be a non-empty string.',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 路径安全处理
        const newFileId = sanitizeUploadFolder(body.newFileId.trim());

        const db = getDatabase(env);

        // 获取当前文件数据
        const fileData = await db.getWithMetadata(fileId);

        if (!fileData || !fileData.metadata) {
            return new Response(JSON.stringify({
                success: false,
                message: 'File not found.',
            }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 检查目标 File_ID 是否已存在（重复性检测）
        const existingFile = await db.getWithMetadata(newFileId);
        if (existingFile && existingFile.value !== null) {
            return new Response(JSON.stringify({
                success: false,
                message: '目标文件名已存在',
            }), {
                status: 409,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 执行文件迁移
        const metadata = { ...fileData.metadata };
        const DirectoryPath = newFileId.split('/').slice(0, -1).join('/');
        metadata.Directory = DirectoryPath ? `${DirectoryPath}/` : '';
        cleanPersistedMetadataInPlace(metadata);

        if (metadata.Channel === 'S3' || metadata.Channel === 'WebDAV') {
            const result = await relocateRemoteFile({ db, env, fileId, newFileId, record: fileData, metadata });
            if (result.destinationSaved) {
                await finishFileMove(context, fileId, newFileId, result.metadata, result.sourceRetained === true);
            }
            const { status, ...body } = result;
            return new Response(JSON.stringify({ ...body, newFileId }), {
                status: status || 200,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 如果是 R2 渠道的图片，需要移动 R2 中对应的图片
        if (metadata?.Channel === 'CloudflareR2') {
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

        // 旧版 Telegram 渠道和 Telegraph 渠道不支持重命名
        if (metadata?.Channel === 'Telegram' || metadata?.Channel === undefined) {
            return new Response(JSON.stringify({
                success: false,
                message: '旧版 Telegram/Telegraph 渠道不支持重命名',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 更新 KV 存储
        await db.put(newFileId, fileData.value, { metadata });
        if (metadata.Channel === 'CloudflareR2') await env.img_r2.delete(fileId);
        await db.delete(fileId);

        await finishFileMove(context, fileId, newFileId, metadata);

        return new Response(JSON.stringify({
            success: true,
            newFileId,
            metadata: await buildFileMetadataForManagement(db, env, metadata),
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });

    } catch (error) {
        console.error('Error renaming file:', error);
        return new Response(JSON.stringify({
            success: false,
            message: error.message || 'Internal server error.',
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
    }
}
