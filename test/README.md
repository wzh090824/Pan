# Backend regression tests

This directory organizes regression tests by functionality and serves as the starting point for future coverage. MIME and input-format edge cases belong in the relevant business module; shared file-type and extension rules have their own suite to avoid duplicate assertions.

**Whenever test files, cases or helpers are added, removed, renamed or changed, update this README in the same PR.** Review the affected module descriptions, coverage, limits and execution instructions against the final behavior. This also applies to changes in helpers or CI checks. Review the code and overview together; unrelated wording changes do not replace checking their accuracy.

## Running the checks

Use Node.js 22 and the repository's existing Mocha setup from the main repository root:

```sh
npm ci
npm test
npm run test:server
npx --no-install wrangler pages functions build functions --outdir data/ci-pages-build
```

`npm test` requires neither a running server nor cloud credentials. Tests use isolated in-memory databases and storage doubles, with real local file IO in freshly created system temporary directories for the local R2 adapter and its download route. They do not read or write application data in `data/` or contact live cloud storage services.

Run a single module or filter by a test name:

```sh
npm test -- test/upload.test.js
npm test -- test/read.test.js
npm test -- test/downloadPage.test.js
npm test -- test/localStorage.test.js
npm test -- test/telemetry.test.js
npm test -- test/delete.test.js
npm test -- test/update.test.js
npm test -- test/update.test.js --grep "rename"
```

The current Mocha entry point automatically loads `.js` test files directly inside `test/`. Files in `helpers/` are not standalone suites; `smoke/serverImports.mjs` runs separately through `npm run test:server`. When adding suites in subdirectories, update test discovery and confirm CI finds them.

## Module overview

| Module | Test file | Production entry points | Covered behavior |
| --- | --- | --- | --- |
| Upload | [upload.test.js](upload.test.js) | `functions/upload/` | Upload permissions and IP blocking; ordinary-upload method, multipart body and file-field validation before location lookup or storage; zero-byte files; unchanged cleanup and multipart-control dispatch; directory cleanup and original-name collision avoidance; R2/S3/WebDAV types and metadata; Telegram special formats and compression settings; R2/S3 multipart initialization, upload and completion; HuggingFace direct upload and commit |
| Reading and querying | [read.test.js](read.test.js), [fileHeaders.test.js](fileHeaders.test.js) | `functions/file/`, `functions/play/`, `api/manage/list.js`, `random/` | R2 GET and metadata-only HEAD; inline audio/video media playback headers and byte-exact ranges, including historical generic media metadata; extensionless playback token decoding and request delegation; explicit media downloads; safe RFC 8187 filenames and metadata validation; explicit, open-ended and suffix byte ranges, clamping, unsatisfiable ranges and full-response fallbacks; strong ETag and date `If-Range` matching with weak/stale-validator fallback; zero-byte and missing objects; real local-R2 HEAD and range downloads; invalid IDs and missing records; external redirects and explicit-download proxying with HEAD/conditional headers; active-content attachment handling; administrator preview permissions and private caching; safe 503 responses before file reads when security configuration is unavailable; file listing and search |
| Download page | [downloadPage.test.js](downloadPage.test.js) | `functions/file/downloadPage.js`, `file/fileTools.js` | Direct image/video/audio links and download pages for other files; HEAD/Range/explicit-download/admin-preview bypasses; escaped file metadata; download URLs preserving access parameters while share URLs omit credentials and other query parameters; weighted locale selection; absent versus zero file sizes; timestamp units and explicit UTC fallback; per-response CSP script nonces |
| Deletion | [delete.test.js](delete.test.js) | `api/manage/delete/` | R2 deletion and idempotency; single/batch/folder existence results and missing-record index cleanup; partial failures with file and index preservation on storage errors; actual S3 object keys; batch-ID normalization, deduplication and limits; index updates and cache invalidation |
| Duplicate scan | [dedupScan.test.js](dedupScan.test.js) | `api/manage/dedup/scan` | Node capability probe; read-only content grouping and earliest valid timestamp selection; corrupt/missing index and record handling; duplicate index IDs; pending/concurrent index changes; partial reports; actual byte limits and stream cancellation; deadlines covering storage reads and hashing; release of late storage responses even when timers and the wall clock disagree |
| Updates | [update.test.js](update.test.js), [remoteMove.test.js](remoteMove.test.js) | `api/manage/metadata/`, `rename/`, `move/` | Editable metadata fields, preservation of existing data and removal of historical credentials; R2 rename and moves between folders or to root; S3/WebDAV copy-before-metadata source preservation; same-directory move idempotency; file/folder conflicts and self/descendant-folder rejection; source preservation on copy or destination-metadata failure; legacy Telegram limitations; real index consistency after updates |
| Authentication and sessions | [auth.test.js](auth.test.js) | `utils/auth/`, `utils/sysConfig.js`, `api/manage/_middleware.js` | Old/new password formats, administrator/user separation and intentional unconfigured access; token permissions and expiry; authCode sources and precedence; session validity, cookies, bounded TTL and logout; management permission mapping, preflight and caching policies; denied authentication when security settings are corrupt or unavailable, with safe non-cacheable management errors |
| Image processing | [imageProcessing.test.js](imageProcessing.test.js) | `functions/file/imageTransform.js` | Parameter validation, processor format support, historical generic types, original-image fallback, input formats and output headers |
| AI tags | [ai.test.js](ai.test.js) | `api/manage/ai/tags.js` | Original formats, preview-type normalization, signatures and size limits; AI invocation only for valid input |
| Shared file-type rules | [fileTypes.test.js](fileTypes.test.js) | `utils/mimeTypes.js` | MIME normalization, case-sensitive parameters, explicit-type precedence, extension inference, unknown/ambiguous extensions and random-image keywords versus strict classification |
| Deployment runtime | [runtime.test.js](runtime.test.js), [serverCompatibility.test.js](serverCompatibility.test.js) | `_middleware.js`, `api/userConfig.js`, `deploy/server/` | Pages default and Node/Worker adapter markers; configured environment values cannot override the platform; frontend runtime field; production server routes through Node adapters; Sharp/Hono response compatibility |
| Upstream telemetry removal | [telemetry.test.js](telemetry.test.js) | `upload/_middleware.js`, `utils/middleware.js`, `api/manage/sysConfig/others.js` | Telemetry disabled for new and legacy opt-in settings; saves retain unrelated settings; uploads execute once without outbound telemetry requests or copied credentials; database-binding checks and CORS preflight remain active |
| Local object storage | [localStorage.test.js](localStorage.test.js), [localMultipart.test.js](localMultipart.test.js) | `deploy/server/r2Storage.js` | Real temporary-file IO; missing objects; body-free HEAD; consistent size and modification time across HEAD, full GET and ranged GET; Last-Modified without a fabricated strong ETag; zero-byte objects; updated timestamps and deletion; atomic bounded-memory writes; multipart checksum and sequence validation; reserved session-path and symlink guards; best-effort cleanup after successful publication |
| Server imports | [smoke/serverImports.mjs](smoke/serverImports.mjs) | Main routes above and `functions/dav/` | Unmodified route imports and handler exports through the production loader |

Business paths in the table are relative to `functions/`, except those already starting with `functions/` or `deploy/`. Extend the relevant suite when changing one feature. A substantial independent feature can have its own module; add its entry points, scope and boundaries here instead of accumulating unrelated behavior in one file.

### Current coverage limits

- Upload input validation covers ordinary uploads; multipart-control dispatch and selected complete multipart flows are exercised, but malformed inputs across every chunk endpoint, rate limits, retries, interruption recovery and automatic failover are not fully covered.
- File-content tests primarily cover Cloudflare R2 doubles and the real local R2 adapter. External proxy tests replace upstream fetches. Other remote channels' range/conditional semantics are not fully covered. Listing tests use the real index and management API, but do not fully cover index rebuilding, corruption recovery, all tag filters or every database adapter.
- Download-page tests verify generated HTML, URLs, locale/metadata formatting and security headers. They do not run the clipboard API, browser timezone display, keyboard interaction or responsive layout in a browser; visual and interaction checks are separate from this automated suite.
- Deletion tests exercise single-file, batch and nested-folder handlers with real index operations. Folder listings and storage responses are mocked; the suite does not exercise recursive listing over HTTP or every remote channel's failure semantics.
- Updates cover metadata, individual R2 renames/moves and selected folder validation/conflicts. They do not establish atomic recursive directory moves, recovery across every intermediate failure, or race-free collision handling under concurrent requests.
- Image processing, AI and random-image tests cover the behavior listed above. Extend their suites when those features change.
- The local-storage suites cover the complete multipart adapter through controlled cleanup failures, but do not cover every filesystem permission failure, concurrent replacement, or every operating system's filesystem behavior.
- Remote storage, cache invalidation and AI calls use doubles. There are no live cloud end-to-end tests, complete Docker image startup checks, comprehensive management-UI checks or production Cloudflare deployment checks in this suite.

Keep gaps explicit here until the corresponding tests exist. Passing CI does not establish that every basic capability has been verified.

## Helpers and isolation boundaries

| Helper | Purpose and limits |
| --- | --- |
| [helpers/loadFunction.js](helpers/loadFunction.js) | Replaces named imports in source modules to inject storage, configuration and other dependencies while executing real handlers. MIME imports use the real shared utility. Recheck substitution when production imports change |
| `memoryDatabase()` | Isolated records and metadata per test; metadata reads return copies and listings sort by key. It implements only the interfaces needed by tests and does not verify KV/D1/SQLite pagination, TTL or consistency semantics |
| [helpers/context.js](helpers/context.js) | Builds requests, route parameters and environments, and collects `waitUntil` tasks. Await those tasks before asserting background results; queuing work does not establish successful completion |
| [helpers/files.js](helpers/files.js) | Creates PNG header/dimension samples for header inspection. These samples are not complete, decodable images |
| [helpers/management.js](helpers/management.js) | Shared deletion/update environment with the real index, metadata cleanup and management view; in-memory R2 objects, channel configuration and cache doubles. `readFiles()` awaits background tasks and queries the real index to verify final results |

The local-storage and local-download-route tests create dedicated directories with `mkdtemp` under the operating system temporary directory and remove only their own fixtures. The local-storage suite resolves and checks its temporary path before recursive cleanup. Cloud storage remains mocked, and no fixture points to the application's `data/` directory.

Authentication tests use the real authentication core, password checks, sessions and token validation, with database access replaced. Availability tests additionally exercise the real security-settings loading path against malformed records and injected read failures. Upload/read route tests may replace authentication dependencies to exercise their own entry branches; `auth.test.js` protects the complete authentication boundary. Telemetry tests intercept and restore global `fetch` to assert that upload middleware makes no outbound reporting request.

Isolated loading cannot detect every module-resolution issue. CI therefore also imports routes through the production server loader and builds Pages Functions. When testing a new route, add its real entry point to `smoke/serverImports.mjs` as appropriate and retain both checks.

## Extending and maintaining the suite

1. Choose a module by behavior and specify the expected result. Each case should protect a clear behavior; parameterize related boundaries and use separate files for substantial independent features.
2. Prefer real business code. Inject doubles at configuration, database, storage, cache and AI boundaries rather than replacing the core logic being tested.
3. Assert observable results, including status codes, headers, response data, persisted records, file content and indexes. For deletion/update failures, also verify that original and unrelated data are preserved.
4. Where practical, include a regression that fails before the fix and passes afterward. Retain assertions for previously correct behavior; avoid testing only the new branch or reproducing implementation logic in assertions.
5. Create independent state and restore modified globals. Do not use real credentials, production data, arbitrary fixed delays or external network dependencies. Clean up timer tasks so they cannot hold the process open.
6. **Update this README in the same PR**: module overview, coverage limits and affected helper descriptions. Changes to entry points, dependencies or execution also require updated commands and CI configuration.
7. Run the affected module, then `npm test` and `npm run test:server`. Also build Pages Functions when changing shared production modules, imports or build behavior. Report actual results and unverified environments in the PR.

## CI

The main repository's `.github/workflows/regression.yml` runs on PRs targeting `main`, pushes to `main` and manual dispatches. It:

1. Installs dependencies from the lockfile.
2. Runs `npm test`.
3. Runs `npm run test:server`.
4. Builds Pages Functions.

The runner reports test counts; this document maintains functional scope rather than a fixed numeric pass criterion. CI supports code review. Changes that need real channel or deployment validation should describe that verification in the PR.
