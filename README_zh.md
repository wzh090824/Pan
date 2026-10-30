# Pan 文件云盘

Pan 是用于存储和分享任意格式文件的自托管网盘。图片和视频通过直链打开；文档、安装包、压缩包等文件进入 Pan 下载页，查看文件信息后再下载。

## 功能

- 通过浏览器管理界面上传、整理、重命名和下载文件。
- 图片和视频保持直链；其他文件类型使用独立下载页。
- 下载页显示文件类型、准确大小和本地上传时间，支持复制分享链接、深色模式和手机访问。
- R2 和本地存储支持断点续传；移动文件遇到同名目标会提示冲突，避免覆盖已有文件。
- 支持任意文件格式，并保留安全文件名和 MIME 类型。
- 支持 Docker、Cloudflare Pages 和 Cloudflare Workers 部署。
- 支持本地磁盘、Cloudflare R2、无 R2 时的 D1、S3 兼容存储、WebDAV、Telegram、Discord 和 Hugging Face。
- 提供 HTTP 上传接口和 WebDAV，可连接兼容客户端。
- 不向原项目或第三方遥测平台发送请求信息。

## 快速开始

推荐通过 **Cloudflare 网页部署**：

1. 在 Cloudflare 创建 D1 数据库，并使用 `database/init.sql` 初始化。R2 存储桶是可选项；未绑定 `img_r2` 时，Cloudflare 部署会通过内置兼容适配器把文件分块存入 D1。
2. 在 **Workers & Pages → Pages → Connect to Git** 中选择本仓库，分支为 `main`。
3. 框架预设选 **None**，根目录为仓库根目录，构建命令 `npm ci`，输出目录 `frontend-dist`，`NODE_VERSION=22`。
4. 添加 D1 绑定 `img_d1`，按需添加 R2 绑定 `img_r2`，设置 `BASIC_USER`、`BASIC_PASS`、`AUTH_CODE`，然后重新部署。
5. 打开 `/adminLogin`。R2 兼容存储通道会使用原生 R2；没有 R2 时自动改用 D1。

完整操作和排错见 [Cloudflare Pages 网页部署](docs/DEPLOYMENT_zh.md#cloudflare-pages-网页部署)。

### Docker 本地部署

Docker Compose 会构建本仓库代码，并将数据库和本地文件保存在 `./data`：

```sh
git clone https://github.com/wzh090824/Pan.git
cd Pan
cp .env.example .env
```

在 `.env` 中设置强随机 `AUTH_CODE` 和 `BASIC_PASS`，然后启动：

```sh
docker compose up -d --build
```

打开 `http://localhost:7658`，并在 `/adminLogin` 使用 `.env` 中的 `BASIC_USER` 和 `BASIC_PASS` 登录。

查看[部署指南](docs/DEPLOYMENT_zh.md)，了解 Docker、Cloudflare Pages 网页部署、Cloudflare Workers、存储绑定和安全配置。English: [Deployment guide](docs/DEPLOYMENT.md)。

## 上传与下载

可以通过网页、WebDAV 客户端或 HTTP API 上传。配置 Cloudflare R2 存储通道后，可用以下命令上传文件：

```sh
curl -H "authCode: YOUR_UPLOAD_CODE" -F "file=@./backup.7z" "https://your-domain/upload?uploadChannel=cfr2"
```

接口会返回文件的 `src` 地址。图片和视频通过该地址直链打开；其他格式显示 Pan 文件页。追加 `?download=1` 可直接下载文件内容。将服务公开前，请在安全设置或 `AUTH_CODE` 环境变量中设置上传访问码。

下载页的分享按钮只复制文件地址，不附带访问码、Token 或管理员参数。复制受浏览器权限限制时，会选中链接供手动复制。文件大小未知时显示“未知”，零字节文件仍可正常上传和下载。

## 存储

Docker 将 SQLite 数据库和本地文件保存在 `./data`。Cloudflare Pages 和 Workers 使用 D1 或 KV 保存元数据。文件正文优先存入原生 R2；未绑定 `img_r2` 时，内置 D1 适配器会把任意二进制内容分块保存。D1 的容量和每日操作额度仍然有效，大型文件或长期存档建议使用 R2 或 Hugging Face。

## 许可

Pan 基于 [CloudFlare ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed) 改造，并保留其 MIT 许可和版权声明，详见 [LICENSE](LICENSE)。
