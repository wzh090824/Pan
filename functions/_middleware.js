// 自定义适配器通过请求上下文声明平台；Pages 使用原生 Functions 入口。
// 覆盖同名环境变量，避免用户配置将 Pages/Workers 误判为 Node。
import { createD1R2Adapter } from './utils/storage/d1R2Adapter.js';

export function onRequest(context) {
    const runtime = context.data.serverRuntime;
    context.env.SERVER_RUNTIME = runtime === 'node' || runtime === 'worker' ? runtime : 'pages';
    if (!context.env.img_r2
        && typeof context.env.img_d1?.prepare === 'function'
        && typeof context.env.img_d1?.batch === 'function') {
        context.env.img_r2 = createD1R2Adapter(context.env.img_d1);
    }
    return context.next();
}
