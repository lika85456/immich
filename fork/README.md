# Chunked-upload fork

Upstream Immich with one addition: large uploads in chunks, so videos over 100 MB back up
through a Cloudflare Tunnel. Cloudflare Free rejects any request body over 100 MB with `413`,
and upstream sends each asset as one `POST /api/assets`.

## What changes

| Part | Files |
|---|---|
| Server routes | `server/src/controllers/chunked-upload.controller.ts`, `server/src/services/chunked-upload.service.ts`, `server/src/dtos/chunked-upload.dto.ts`, one line each in `server/src/controllers/index.ts` and `server/src/services/index.ts` |
| Android client | `mobile/lib/repositories/chunked_upload.dart`, one inserted call in `UploadRepository.uploadFile` |
| Release builds | `.github/workflows/fork-release.yml` |

Files over 90 MiB go through the new routes in 8 MiB chunks. Smaller files, iOS, the web
app and servers without the routes keep the upstream path. The routes are not in the
OpenAPI spec, so no generated SDK changes.

## Protocol

`id` is `sha1("<deviceId>|<deviceAssetId>|<originalFileName>|<size>|<fileModifiedAt>")` in hex.
The same file always gets the same id, so a later backup run resumes it.

- `PUT /api/chunked-upload/:id` with `Upload-Offset`, `Upload-Length` and raw bytes. The
  answer is `200 {"size": n}`. A wrong offset gets `409 {"size": n}`, and the client
  continues from `n`. Another request on the same id gets `423`. The size of the part file
  under `upload/<userId>/chunked/` is the only upload state.
- `POST /api/chunked-upload/:id/finish` with `{originalFileName, size, fields}`, where
  `fields` are the multipart fields of `POST /api/assets`. The server hashes and moves the
  part, then calls the normal upload code, so quota, duplicates and live photos behave as
  upstream. The answer is the `POST /api/assets` answer, or `202` after 20 s, and the client
  asks again.

Parts older than 48 hours are deleted when the same user starts a new chunked upload.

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
