# Pan

Pan is a self-hosted cloud drive for storing and sharing files of any format. Images, videos and audio open from their direct links with browser playback and byte-range seeking; documents, installers, archives, and other files use a Pan download page with file details and an explicit download action.

## Features

- Upload, organize, rename, and download files from a browser dashboard.
- Keep image, video and audio URLs direct, with native browser playback and resumable media seeking.
- Share documents, installers and archives through a small download page.
- See file types, exact sizes and local upload times; copy share links on a responsive page with dark mode.
- Resume downloads from R2 and local storage; moving a file to an occupied destination reports a conflict instead of overwriting it.
- Store arbitrary file formats and retain safe filenames and MIME types.
- Deploy with Docker, Cloudflare Pages, or Cloudflare Workers.
- Store objects on local disk, Cloudflare R2, D1 without R2, S3-compatible storage, WebDAV, Telegram, Discord, or Hugging Face.
- Use the HTTP upload API or connect WebDAV clients.
- No request telemetry is sent to the upstream project or third-party telemetry services.

## Quick Start

Deploy from the **Cloudflare dashboard**:

1. Create and initialize a D1 database with `database/init.sql`. An R2 bucket is optional; without the `img_r2` binding, Cloudflare deployments store file chunks in D1 through the built-in compatibility adapter.
2. Choose this repository under **Workers & Pages → Pages → Connect to Git**, using the `main` branch.
3. Select the **None** framework preset, keep the repository root, set the build command to `npm ci`, the output directory to `frontend-dist`, and `NODE_VERSION=22`.
4. Add the D1 binding `img_d1`, optionally add the R2 binding `img_r2`, set `BASIC_USER`, `BASIC_PASS` and `AUTH_CODE`, then redeploy.
5. Sign in at `/adminLogin`. The R2-compatible storage channel uses native R2 when available and otherwise uses D1.

See [Cloudflare Pages dashboard deployment](docs/DEPLOYMENT.md#cloudflare-pages-dashboard-deployment) for the full setup and troubleshooting steps.

### Local deployment with Docker

Docker Compose builds this repository and persists the database and local files under `./data`:

```sh
git clone https://github.com/wzh090824/Pan.git
cd Pan
cp .env.example .env
```

Set a strong `AUTH_CODE` and `BASIC_PASS` in `.env`, then start Pan:

```sh
docker compose up -d --build
```

Open `http://localhost:7658`. Sign in at `/adminLogin` with the `BASIC_USER` and `BASIC_PASS` values from `.env`.

The [deployment guide](docs/DEPLOYMENT.md) covers Docker, Cloudflare Pages dashboard deployment, Cloudflare Workers, storage bindings, and security. 简体中文：[部署指南](docs/DEPLOYMENT_zh.md)。

## Upload and Download

Upload through the browser, a WebDAV client, or the HTTP API. For example, with a Cloudflare R2 channel configured:

```sh
curl -H "authCode: YOUR_UPLOAD_CODE" -F "file=@./backup.7z" "https://your-domain/upload?uploadChannel=cfr2"
```

The API returns a `src` URL. Images, videos and audio open directly; the browser uses range requests to play and seek supported media. Other formats display the Pan file page. Append `?download=1` to download the stored bytes directly. Set an upload access code in the security settings or with `AUTH_CODE` before exposing uploads publicly.

The share button copies the file URL without access codes, tokens or administrator parameters. If clipboard access is unavailable, the link is selected for manual copying. Missing sizes display as “Unknown”; empty files can still be uploaded and downloaded.

## Storage

Docker stores its SQLite database and local objects under `./data`. Cloudflare Pages and Workers use D1 or KV for metadata. Native R2 is preferred for object data; if `img_r2` is absent, the D1 adapter stores arbitrary binary content in bounded chunks. D1 capacity and daily operation limits still apply, so use R2 or Hugging Face for larger collections.

## License

Pan is derived from [CloudFlare ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed) and retains its MIT license and copyright notice. See [LICENSE](LICENSE).
