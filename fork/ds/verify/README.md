# Verify a fresh Immich deployment

Run in an isolated test devbox against the new public tunnel origin. The verifier only contacts the supplied server and never follows HTTP redirects. Use a server with an existing password-login administrator and working background jobs. It creates one disposable non-admin owner and a second account for sharing and chunk isolation. It never signs up an administrator, changes server configuration, empties the global trash or imports user media.

## Prepare

From this directory, use Python 3.11 or newer, ExifTool, FFmpeg and ffprobe. The OCR fixture uses FFmpeg drawtext and DejaVu Sans. Only live events and the offline WebSocket test need the Python websockets package. The following setup was tested in the devbox.

```sh
nix shell nixpkgs#python3 nixpkgs#ffmpeg-headless nixpkgs#exiftool --command bash
python3 -m venv /var/tmp/verify-python
/var/tmp/verify-python/bin/python -m pip install websockets==17.4
/var/tmp/verify-python/bin/python -m unittest -v test_offline
```

The offline suite generates and decodes real fixtures and exercises loopback HTTP and WebSocket simulators. It needs no credentials. Keep at least 500 MiB available under `/var/tmp` or select another local directory with `--workdir`.

## Run against the new deployment

Provide a regular, non-symlink JSON file containing just the string fields `email` and `password`. Place it outside Git, owned by the account running the verifier, mode 0600. Transfer it separately from the source. Never put passwords, tokens or share keys in command arguments. Substitute the new tunnel URL and private file path in these examples. An optional trailing `/api` is accepted. Plain HTTP is restricted to loopback.

```sh
/var/tmp/verify-python/bin/python verify.py --url https://new.example.invalid --credentials /private/admin.json --groups image gateway chunks
/var/tmp/verify-python/bin/python verify.py --url https://new.example.invalid --credentials /private/admin.json --timeout 300
/var/tmp/verify-python/bin/python verify.py --url https://new.example.invalid --credentials /private/admin.json --groups performance --workers 6 --requests 120 --p95-ms 1500
```

Omit `--groups` to run everything. Each group creates its own fixtures. JSON lines report the run ID, group status, timings, metrics and cleanup. Groups continue after failure. The process exits nonzero for any failed group, setup error or incomplete cleanup. Diagnostics deliberately omit response bodies, headers, raw exception messages and subprocess output. Allow for cold model startup and video processing with `--timeout` (default 180 seconds per background operation) and `--http-timeout` (default 120 seconds per socket operation).

| Group | Checks |
| --- | --- |
| image | Random JPEG, camera and GPS EXIF, capture time, duplicate preflight and multipart retry, SHA-1 API checksum, SHA-256 download, beginning and end ranges, decodable thumbnail and preview |
| gateway | Private HEAD, content length, ETag, conditional 304, invalid range 416, stale If-Range, anonymous denial and internal header protection |
| chunks | Invalid length, wrong checksum and restart, cross-account isolation, XMP sidecar rating, resume and finish replay |
| resumable | v4 partial POST above 100 MiB, HEAD, cancellation, stale offset, PATCH, duplicate, SHA-256 and H.264 playback |
| v4image | v4 JPEG checksum rejection, retry, XMP sidecar, EXIF and SHA-256 |
| video | Short MJPEG MOV, metadata, poster sizes, original integrity, ranged playback and decoded transcode |
| large | Real noisy MOV above 100 MiB, 8 MiB PUTs, disconnect and resume, stale offset and premature finish conflicts, 202 polling, finish replay, original SHA-256 and video checks |
| timeline | Structured and legacy search, rating, favorites, map coordinates, bounding boxes, archive, trash and scoped restore |
| library | Tag filters, cursor pagination, stack primary change, download manifest and ZIP entry hashes |
| sharing | Private asset and album denial, viewer and editor roles, comments, revocation, guest metadata restrictions and download policy |
| permissions | Anonymous and non-admin restrictions, scoped API key reads, write and download denial, revocation |
| edits | Invalid rotation, crop and rotation readback, decoded output dimensions, unchanged source and edit reset |
| events | Authenticated Socket.IO connection, correlated upload, trash and restore events |
| ml | Image embedding retrieval, text search and people API availability |
| ocr | Rendered word recognition, confidence and OCR search |
| account | Preference isolation, profile picture creation, replacement and deletion, image statistics and calendar counts, PIN setup, change and reset, locked folder visibility and original downloads |
| sync | Mobile JSON lines stream, initial checksums and albums, incremental favorite updates, acknowledgment replay protection and asset backfill |
| sync4 | Mobile sync with AlbumsV3 and PendingResetV1, including incremental updates and selective backfill |
| performance | Concurrent uploads, duplicate races and mixed asset, metadata search, timeline and thumbnail reads |

Before removing accounts the verifier waits for active and waiting jobs to drain and checks for increases in failed job counts. Run on a dedicated installation since these counts cover all users.

Throughput is measured from the client. Chunk throughput includes the deliberate resume and finish. The large group also times accepted data PUTs and finalization separately, then alternates single and four-way range downloads twice after transcoding and verifies every reconstructed SHA-256. Percentiles use nearest rank. Mixed read latency includes connection startup where applicable. The default sample is four workers and 40 reads. Set an explicit `--p95-ms` threshold for a release gate. Use a longer workload for capacity planning.

ML and OCR groups fail if disabled. The generated images test retrieval and OCR, without evaluating semantic rank or face identification. Video checks expect the default transcoding policy to convert MJPEG. These API checks cannot establish whether the Worker is stateless, inspect S3 deletion directly, prove Redis is absent, or validate recovery across a forced restart.

## Cleanup

After success, failure, Ctrl-C or SIGTERM, the verifier requests forced removal of only non-admin accounts matching the exact random run ID, generated address and name. It waits for their disappearance from the admin API, logs out the admin session, and removes local fixtures. If interrupted before completion, rerun cleanup with the same origin and the printed 24-character ID.

```sh
/var/tmp/verify-python/bin/python verify.py --url https://new.example.invalid --credentials /private/admin.json --cleanup-run RUN_ID
```

Cleanup waits for accounts already marked removing. If deletion repeatedly times out, inspect the background job queue. A hard kill can leave local `immich-verify-*` directories in the chosen work directory. Remove the private credentials file and disposable devbox when verification is complete.
