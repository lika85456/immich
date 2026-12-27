# Immich 4.0.1 on Durable Stack

This branch builds on the fork's `chunked` Android upload protocol. It targets a fresh library. Do not mount an existing PostgreSQL data directory or point this build at an existing Immich file tree.

## Layout

| Resource | Responsibility | Persistent data |
| --- | --- | --- |
| ImmichWeb | Stateless Node 24 Worker with immutable web assets, API proxy, Socket.IO upgrades and authorized S3 response streaming | None |
| ImmichCore/main | One private Durable Machine running the Immich API, web shell, jobs, Sharp, ExifTool and FFmpeg | Replicated 24 GiB STATE disk at `/state` with metadata, job state and locks |
| ImmichMedia | Private DS S3 bucket for originals, XMP, previews, thumbnails, profile pictures, encoded video and SQLite snapshots | Two object copies and three log copies with two synchronous acknowledgements |
| ImmichML/main | Private Immich 4.0.1 inference server that sleeps after 20 idle minutes | Disposable model cache |

The Core machine uses one writable SQLite database in WAL mode with full synchronization, foreign keys and independent read snapshots for streaming jobs. A second SQLite file holds delayed, queued, active and failed jobs. Active jobs are eligible for replay on restart. The two processes communicate over local sockets. No PostgreSQL or Redis service is required. The checkout retains the upstream drivers for installations without the DS binding.

Core listens on the private port before initializing storage bindings. HTTP requests wait for application startup. Never expose Core directly. Only the public Worker may request delegated object keys. It removes client-supplied internal headers, asks Core for authorization on each media request and streams the object from the private bucket with range and cache validators. Credentials and object keys stay out of public response headers.

The 64 GiB cache disk at `/data` holds incomplete transfers, transient processing files and per-process read caches. Some jobs require a complete local input. A successful chunk finish publishes the object before recording its metadata. Failed publication leaves the assembled part available for another finish attempt. A lost cache can require restarting an unfinished transfer. See the [client compatibility table and protocol](../README.md) for request sizes, retries and cleanup.

## Build

Use an isolated Linux amd64 sandbox with Node 26, the workspace's pinned pnpm version, Skopeo, jq and GNU tar. Run from the repository root. Keep the output directory outside the checkout.

```sh
pnpm install --frozen-lockfile
pnpm --dir packages/sdk build
pnpm --dir packages/plugin-sdk build
pnpm --dir packages/cli build
pnpm --dir server build
pnpm --dir web build
(cd server && node src/sqlite/generate-schema.mjs --check)
mkdir -p ../oci
fork/ds/image/build.sh ../oci/base ../oci/core server/dist web/build packages/cli/dist
skopeo copy docker://ghcr.io/immich-app/immich-machine-learning:v4.0.1 oci:../oci/ml:immich
```

The image builder uses the fork's pinned amd64 base manifest and overlays the compiled server, CLI, web app and entrypoint. The ML manifest used for verification was `sha256:9abb0e727145a7ae3a446efbe6981cc2dfc5267f72595cc47abae4a6126656ce`. Rebuild the base when updating native dependencies or upstream versions. Regeneration of the schema describes a fresh database. Existing installations also need an explicit migration when the schema changes.

## Install on a new stack

Run the DS v3 CLI from the trusted deployment environment. The script uses the existing DS_URL and DS_TOKEN settings. Replace the example placement arguments below with your cluster patterns. The state disk requires multiple eligible runners. Deploy the private resources first.

```sh
fork/ds/deploy.sh bucket
fork/ds/deploy.sh ml ../oci/ml 'runner-a*' 'runner-b*'
ds new ImmichML/main --template ImmichML
fork/ds/deploy.sh core ../oci/core 'runner-a*,runner-b*,runner-c*'
ds new ImmichCore/main --template ImmichCore
ds ls --template ImmichCore
```

Create the first administrator over the private DS machine route. Supply a protected JSON file outside Git with the fields `name`, `email` and `password`. Use a trusted connection to the control plane. Keep this file and all login responses private.

```sh
printf 'Authorization: Bearer %s\n' "$DS_TOKEN" | curl -fsS --header @- \
  -H 'Content-Type: application/json' --data-binary @/private/signup.json \
  "${DS_URL%/}/v1/machines/ImmichCore%2Fmain/http/api/auth/admin-sign-up" -o /dev/null
fork/ds/deploy.sh web web/build immich.example.org 'runner-a*,runner-b*'
```

The web step checks that signup is complete. Point the hostname at the stack's Cloudflare Tunnel using a proxied DNS record. Set the external domain in Immich administration to the public HTTPS origin. Confirm that login and `/api/server/ping` work. Keep the bucket and both machines private.

For the v4 resumable upload API set the maximum append size under upload settings to 8,388,608 bytes. Confirm that an OPTIONS request to `/api/uploads` advertises `max-append-size=8388608`. Keep clients on requests below the proxy limit. The fork web app and CLI split files at 90 MiB. The Worker forwards final responses including the resumable 201 Location. If the connection drops before that response, the client may need to restart the first request.

## Configuration

Two new bindings are required in this deployment.

| Binding | Set by | Purpose |
| --- | --- | --- |
| `IMMICH_MEDIA_BUCKET` | DS binds ImmichMedia on Core and Web | Private S3 endpoint. On the server it selects SQLite, local jobs, socket IPC and bucket storage. The DS entrypoint fails if missing. |
| `IMMICH_CORE` | DS binds the ImmichCore template on Web | Private API base URL. The Worker targets the instance named `main`. |

Existing settings are set in the [entrypoint](image/start.sh) or [deployment script](deploy.sh). DS supplies PORT and DS_BINDINGS. The entrypoint sets IMMICH_PORT from PORT, sets IMMICH_MEDIA_LOCATION to /data, and appends /main/ to the IMMICH_MACHINE_LEARNING_URL machine binding. The script sets the request timeout, log level and repository and source metadata. The private inference image listens on port 8080 with three request threads and three intra-op threads. No public bucket URL or static S3 key is needed.

## Operations

Before upgrading from 3.4.2, save a verified database snapshot and a separate copy of the media. On startup the v4 server upgrades SQLite schema 1 to 2 in a transaction. It preserves the setup flag and existing CLIP selection. Check that the server reports an initialized instance before opening public traffic. Restoring a schema 1 snapshot requires the matching older server in isolation before upgrading again.

For code updates rebuild from a clean commit, push that revision and rerun the core and web steps with matching bundles. Update the existing template in place. Do not create a second writer or delete the machine. Keep the previous OCI bundle and matching web build for rollback. Deploy the earlier revision only when it supports the current SQLite schema. Check the Core machine, public ping, release metadata and failed job counters after an update.

Create a database backup from administration or send an authenticated `POST /api/jobs` with `{"name":"backup-database"}`. The online backup includes committed WAL data. Download the resulting `.sqlite.gz` through the authenticated backup API. Protect the file as sensitive user data. The maintenance restore flow checks the schema, database integrity, foreign keys and administrator, creates a restore point, and clears stale pending jobs. It accepts a matching SQLite snapshot. PostgreSQL dumps and FUTO snapshot rollback are unsupported. Database snapshots do not include media. Keep independent backups of the state disk and bucket, and test restore in isolation.

Use the [live verifier](verify/README.md) on a dedicated instance. Run `node --test fork/ds/worker.test.mjs` for the local gateway contract. Use Immich's untracked-file, missing-file and checksum checks to reconcile references after a storage interruption. If a job failed after the upload committed, run the corresponding missing-metadata or missing-derivative job.

### Limits

- The public hostname still enforces the proxy's request limit. A client sending one oversized multipart request must switch to a chunk-capable client.
- Use one Core machine with one API process and one job processor. Assembly locks and completed-upload responses are local to the API process. There can be a short outage during Core updates.
- The storage API reports the local staging volume in its disk fields. S3 exposes no capacity figure through this binding. The fork web UI shows account usage and honors configured user quotas.
- SQLite computes exact vector distances over filtered candidates. Search latency can grow with the library. Text similarity and geodata ranking can differ from PostgreSQL.
- Managed uploads are bucket objects. Arbitrary external filesystem libraries still need their own mounted paths. No existing library is imported by deployment.

See the [verified release results](verify/RESULTS.md) for measured timings, regression checks and remaining coverage gaps.
