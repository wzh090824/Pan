# Deployment

Pan supports Docker with local persistent storage, Cloudflare Pages dashboard deployment, and Cloudflare Workers. Cloudflare deployments use D1 or KV for metadata. Native R2 is preferred for file contents; without an R2 binding, the built-in D1 compatibility adapter stores arbitrary files in bounded BLOB chunks.

## Docker Compose

Requirements: Docker Engine or Docker Desktop with Docker Compose v2.

```sh
git clone https://github.com/wzh090824/Pan.git
cd Pan
cp .env.example .env
```

Edit `.env` before starting. Set a unique access code and administrator password; do not deploy with the example placeholders. Generate random values with a password manager or `openssl rand -hex 32`.

```dotenv
AUTH_CODE=replace-with-a-long-random-upload-access-code
BASIC_USER=admin
BASIC_PASS=replace-with-a-long-random-admin-password
```

Build and start the service:

```sh
docker compose up -d --build
docker compose logs -f pan
```

The web service listens on port `7658`. Open `http://localhost:7658`; the administrator login page is `/adminLogin`. Change the published port in `docker-compose.yml` if needed.

SQLite data and locally stored objects are written to `./data`, mounted at `/app/data` in the container. Back up this directory regularly. To stop the service, run `docker compose down`; this leaves `./data` in place.

PowerShell users can copy the environment template with:

```powershell
Copy-Item .env.example .env
```

## Cloudflare Pages dashboard deployment

This path connects the GitHub repository to Cloudflare Pages in the Cloudflare Dashboard. The repository-root `functions/` directory contains Pages Functions, and `frontend-dist/` contains the prebuilt web interface. Keep the project root set to the repository root; do not set it to `frontend-dist/`.

### 1. Create Cloudflare resources

Create a D1 database in the Cloudflare Dashboard, then run the contents of `database/init.sql` in its Console/query editor. For a new database, this is the only required schema file because it already includes the `tags` column. Run `database/migrations/v2.2.1_add_tags_column.sql` only when upgrading an existing database that does not have that column.

An R2 bucket is optional. If you create one, for example `pan-files`, it stores file contents. Without R2, initialize the D1 schema from `database/init.sql`; the application uses D1 for both metadata and bounded file-content chunks.

### 2. Create the Pages project from GitHub

1. In the Cloudflare Dashboard, open **Workers & Pages**, create an application, then choose **Pages** and **Connect to Git**.
2. Authorize Cloudflare to access GitHub, select `wzh090824/Pan`, and choose `main` as the production branch.
3. Choose the **None** framework preset. Keep the root directory at `/`, set the build command to `npm ci`, and set the build output directory to `frontend-dist`. If the build settings expose a Node.js version variable, set `NODE_VERSION=22`.
4. Save and deploy. Cloudflare installs dependencies, reads Pages Functions from `functions/`, and publishes the frontend from `frontend-dist/`. Later pushes to `main` trigger production deployments automatically.

### 3. Add Pages bindings and secrets

After the first deployment, open **Settings → Functions → Bindings** in the Pages project. Add these bindings and select the resources created earlier:

| Binding type | Binding name | Purpose |
| --- | --- | --- |
| D1 database | `img_d1` | File metadata and settings; recommended |
| R2 bucket | `img_r2` | Native file content storage; optional |

You can use a KV namespace named `img_url` instead of D1 for metadata, but the no-R2 file adapter requires D1. Do not bind both D1 and KV: the application prefers KV when both are present. D1 alone provides an R2-compatible file channel, so `img_r2` is not required. Configure required bindings separately for production and preview environments.

Under **Settings → Environment variables**, add `BASIC_USER`, `BASIC_PASS`, and `AUTH_CODE` for Pages Functions. Store passwords and access codes as encrypted secrets and configure production values. If preview deployments are enabled, configure separate credentials and required bindings for Preview as well. Do not put these values in the GitHub repository or ordinary plaintext variables.

Under **Settings → Functions**, set the compatibility date to `2024-08-21` and add the `global_fetch_strictly_public` compatibility flag to match the repository's Worker configuration.

### 4. Redeploy to apply bindings and secrets

After saving these settings, return to **Deployments** and choose **Retry deployment** for the latest deployment of `main`. Bindings, secrets, and runtime settings apply only to new deployments; saving settings does not update the version already serving traffic. Wait for the new production deployment to succeed before opening the site. Redeploy after later changes to bindings or environment variables too.

Before using the first deployment, confirm its production settings include `img_d1`, `BASIC_USER`, `BASIC_PASS`, and `AUTH_CODE`. Add `img_r2` when using native R2. If the site reports “Database not configured,” check the binding names, the Production/Preview environment, and whether you have redeployed.

### 5. Sign in and select storage

Open the assigned `*.pages.dev` URL and visit `/adminLogin` to sign in with the configured administrator account. A Cloudflare R2-compatible storage channel appears automatically. It uses native R2 when `img_r2` is bound and otherwise stores data in D1. To use a custom domain, add it under **Custom domains** in the Pages project.

## Cloudflare Workers

Requirements: a Cloudflare account, Node.js 22, and Wrangler 4. This guide uses D1 for metadata and configuration. R2 is optional.

Install dependencies and authenticate Wrangler:

```sh
git clone https://github.com/wzh090824/Pan.git
cd Pan
npm ci
npx wrangler login
```

Create the database and, optionally, an R2 bucket:

```sh
npx wrangler d1 create pan-db
npx wrangler r2 bucket create pan-files
```

Copy the `database_id` returned by Wrangler. Edit `deploy/worker/wrangler.toml` and configure the database. Add an R2 block only when using native R2:

```toml
[[d1_databases]]
binding = "img_d1"
database_name = "pan-db"
database_id = "YOUR_D1_DATABASE_ID"

[[r2_buckets]]
binding = "img_r2"
bucket_name = "pan-files"
```

Initialize the D1 schema:

```sh
npx wrangler d1 execute pan-db --remote --file=database/init.sql --config deploy/worker/wrangler.toml
```

A new database does not need the extra migration because `init.sql` already creates the `tags` column. Run the migration SQL only when an existing D1 database is missing that column.

Deploy the Worker and set access credentials as encrypted Worker secrets:

```sh
npm run deploy:worker
npx wrangler secret put AUTH_CODE --config deploy/worker/wrangler.toml
npx wrangler secret put BASIC_USER --config deploy/worker/wrangler.toml
npx wrangler secret put BASIC_PASS --config deploy/worker/wrangler.toml
```

Wrangler prompts for each secret value. Open the Worker URL and visit `/adminLogin` to sign in. A Cloudflare R2-compatible channel appears automatically: native R2 is used when bound, otherwise file chunks are stored in D1.

The database adapter uses KV when both KV and D1 bindings are present. Use only the binding you intend to hold metadata. D1 BLOB storage is appropriate for smaller collections and is constrained by the database, row, and daily operation limits. For larger files, use R2 or the built-in Hugging Face channel. Back up every resource that stores production data.

## Security and operations

- Configure both administrator credentials and an upload access code before making the service public. With no credentials configured, access is open.
- Store production credentials as Docker environment values or Cloudflare Worker secrets. Do not commit `.env` or secrets to Git.
- Pan has removed the upstream telemetry integration. Upload headers, access codes, and session data are not sent to the original project's monitoring service. The legacy telemetry setting remains disabled.
- `AUTH_CODE` protects uploads and the user interface; it does not add a password to public `/file/…` links. Anyone with a file link can access it by default. Enable whitelist mode in the security settings to publish only files marked as whitelisted. Allowed domains provide hotlink protection and do not replace authentication.
- Images, videos, and audio open directly. Supported media uses native browser playback and HTTP range requests for seeking. Other file types use the Pan download page; `?download=1` returns the file bytes with an attachment disposition. Active content such as HTML, JavaScript, and SVG is never rendered inline.
- Set up HTTPS at the public reverse proxy or use the Cloudflare Worker URL. Avoid exposing the Docker port directly to the public internet without TLS and access controls.

## Updating and backups

Before changing versions, back up the Docker `data/` directory or the Cloudflare D1, R2, and external storage data. The Docker Compose deployment builds from the checked-out source, so rebuild after updating the source:

```sh
docker compose up -d --build
```

For Cloudflare Workers, update the source, review any database migrations, then run `npm run deploy:worker` again.
