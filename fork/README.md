# Immich on Durable Stack

The `durable-stack` branch adds S3 media storage and resumable uploads to the Immich fork.
See [Durable Stack deployment and verification](ds/README.md) for the runtime, storage
layout, deployment commands and operational checks.

## Upload clients

Cloudflare enforces its request limit before a request reaches the server. With a 100 MB
limit, the clients below switch to 8 MiB requests for files over 90 MiB. Smaller files use
Immich's ordinary multipart upload.

| Client | Large files |
|---|---|
| Web app from this branch | Upload from the file picker, drag and drop, albums, locked folder or an upload-enabled shared link. Selecting the same file again resumes an interrupted transfer. |
| Android APK from the `chunked` fork | The existing backup client resumes uploads on a later run. |
| CLI built from this branch | `immich upload` resumes the same file and transfers an accompanying XMP sidecar separately. |
| Stock mobile apps, stock CLI and other clients using a single multipart request | The tunnel limit still applies. Use the fork's web uploader, CLI or Android client for large files. |

Android and the CLI probe the server and fall back to multipart when the required
chunk endpoints return 404. The web app requires a matching server. The routes are
excluded from the generated OpenAPI SDK.

## Protocol

Clients choose a stable 40-character lowercase hex upload ID. The web app uses the file's
SHA-1 checksum. Android hashes its device and file metadata. The CLI hashes the absolute
path, size, timestamps and available checksums. The CLI's `--skip-hash` option skips the
asset checksum. The server always hashes the assembled file.

1. Send an empty `PUT /api/chunked-upload/:id` with `Content-Type: application/octet-stream`,
   `Upload-Offset: 0` and `Upload-Length` set to the total file size in bytes. Use the
   returned `size` to resume. For XMP, the CLI uses `PUT /api/chunked-upload/:id/sidecar`
   with its own offset and length.
2. Send raw bytes to the same URL with the current `Upload-Offset`. A successful write
   returns `200 {"size": n}`. A stale offset returns `409 {"size": n}`. Continue from
   byte `n` in either case. A concurrent write or finish returns 423. Retry with backoff.
3. Send `POST /api/chunked-upload/:id/finish` with JSON containing `originalFileName`,
   `size` and `fields` (the non-file fields from `POST /api/assets`). Optional fields
   are `checksum` (hex SHA-1) and `sidecar` (an object containing `size` and `checksum`).
   A mismatched checksum discards the affected part. The server hands both files to the
   normal upload path for permissions, quota, duplication checks, storage and processing.
   A finish taking longer than 20 seconds returns 202. Repeat the same finish request
   until it returns 201 for a new asset or 200 for a duplicate.

Use the same session, API key or upload-enabled shared link on every request.
The server isolates parts by owner and link ID. Sidecar uploads require a session or API
key with upload permission. Each request can carry up to 16 MiB and each file up to
64 GiB, subject to quota and free staging space. The server checks for 1 GiB of free
space beyond the remaining file size.

Incomplete parts stay on local storage under `upload/<userId>/chunked/`. Resumption
depends on this cache surviving. A new transfer by the same user triggers cleanup of
other inactive parts older than 48 hours. A single API process coordinates writes and
keeps finish results for one hour. Completed uploads go through the private S3 binding.

## Upload checks

The server suite covers interrupted transfers, concurrent writers, quota, stale parts,
shared links, checksums, sidecars and repeated finishes. The web and CLI suites include
101 MiB file tests. The gateway suite uses local HTTP servers to verify streaming,
authorization and byte ranges.

```sh
pnpm --filter immich test --run src/services/chunked-upload.service.spec.ts src/controllers/index.spec.ts
pnpm --filter @immich/cli test --run
pnpm --filter immich-web test --run
pnpm --filter immich-web build
pnpm --filter immich-web test:medium
node --test fork/ds/worker.test.mjs
```

## Maintaining the original Android fork

The release procedure below applies to the separate `chunked` branch. Deploy this
branch with the [Durable Stack instructions](ds/README.md).

## Update to a new upstream release

```sh
git fetch upstream --tags
git rebase --onto v<new> v<old> chunked
```

Run the server spec (`server/src/services/chunked-upload.service.spec.ts`) and the mobile
test (`mobile/test/repositories/chunked_upload_test.dart`), push `chunked`, then cut a release.

## Cut a release

Tag `chunked` with `v<upstream version>-chunked.<n>` and push the tag to GitHub:

```sh
git tag -a v3.4.2-chunked.1 -m v3.4.2-chunked.1 chunked
git push github v3.4.2-chunked.1
```

The workflow then:

- pushes `ghcr.io/lika85456/immich-server:<tag>` and `:latest-chunked` (linux/amd64, public),
- builds APKs signed with the release key, app id `app.alextran.immich.prchunked`,
  version name `<tag without v>-prchunked`, version code `upstream code × 100 + n`,
- creates the GitHub release with one APK per ABI and `SHA256SUMS`.

A tag build fails if a signing secret is missing or an APK has a debug signature. The
secrets are `ANDROID_KEYSTORE_BASE64`, `ALIAS`, `ANDROID_KEY_PASSWORD` and
`ANDROID_STORE_PASSWORD`. Every release must use the same keystore, or Android refuses
the update.

A manual run (Actions → Fork Release → Run workflow) builds everything and uploads the
APKs as an artifact. It makes no release.

## Install

- Phone: add `https://github.com/lika85456/immich` to Obtainium as a GitHub source and
  filter APKs by `arm64-v8a`. The app installs as "Immich PR chunked", next to the stock app.
  Turn backup off in the stock app.
- Server: use `ghcr.io/lika85456/immich-server:<tag>` instead of the upstream server image.
  The machine-learning image stays upstream at the same version.
