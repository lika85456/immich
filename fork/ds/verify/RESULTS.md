# Durable Stack verification, 2026-12-26

Immich 3.4.2 ran with the server and web build from `cccc8f03d` and the stateless Worker from `ff03791cd`. The client used the public HTTPS hostname through Cloudflare. Tests created disposable non-admin users and generated fixtures. The existing photo service was outside the test.

## Live results

All 16 [verification groups](README.md) passed in the same run. All 19 job queues drained without new failures. The command used a 240-second processing timeout, four workers, 400 mixed reads and a 500 ms read p95 threshold.

| Check | Result |
| --- | --- |
| JPEG, WebP, PNG and 108,000,152-byte TIFF from the browser | All four originals matched SHA-256. All four originals, four thumbnails and four previews matched again after a Core update cleared the local read cache. |
| Large MOV through the resumable API | 113,456,587 bytes, 14 data PUTs, 12.92 MiB/s including resume and finish, 20.04 MiB/s download, matching SHA-256 and decodable H.264 playback |
| Fork CLI over HTTPS | 112,484,369-byte MOV interrupted after 16 MiB, resumed with XMP rating 4, accepted data bytes equal to original size, matching JPEG and MOV hashes |
| Mobile sync API | 22 request types, initial data, incremental change, acknowledgments, replay check and selective backfill |
| Mixed reads | 103.77 requests/s, median 35.9 ms, p95 47.8 ms, p99 106.0 ms |
| Four concurrent photo uploads | 1.66 files/s, median 1.50 s, slowest 2.41 s |
| Live events and ML | Upload event 1.78 s, image embedding retrieval 5.53 s, OCR result 2.09 s |
| Admin and server API checks | 93 authenticated reads passed |
| Integrity scans | No missing files, untracked files or checksum mismatches |
| Online backup | 57,056,079-byte SQLite gzip object. Authenticated range download passed. The decompressed snapshot passed SQLite integrity and foreign-key checks. |

These timings describe a small test library with synthetic media on a shared cluster. They do not establish throughput for a migrated collection or large-scale similarity search.

## Regressions covered

A temporary bucket write failure exposed a failed finish being cached after consuming the only copy of a transfer. The server now retains the staged parts until publication succeeds and retries transient, replayable bucket requests. A 108 MiB disk-backed fixture survived a simulated 503 and a dropped connection. A separate service test failed sidecar publication after the original had been consumed and successfully repeated finish without retransmission.

An early duplicate response occasionally caused the following bulk check to return 502. The Worker now isolates multipart connections and drains unfinished client requests. A live sequence of three creations, 21 duplicate submissions and 45 bulk checks completed with all expected responses. A test account deleted during inference also exposed stale jobs. The verifier now waits for background work, and CLIP results for deleted assets are discarded.

An earlier load run logged one IPC timeout. A separate test run hit a client DNS lookup failure. Neither recurred in the full passing run. Monitor the job queues, local socket errors, storage latency and public response codes under sustained use.

## Automated coverage and limits

- Server on Node 24.22.1 had 2,557 passing tests, one expected failure and 43 skips, including 42 passkey tests. The SQLite schema drift check and TypeScript check passed.
- All 456 web Chromium tests and 96 production-build Playwright tests passed with retries disabled. The Playwright suite uses mocked API responses. Browser uploads and the live HTTP tests above used real infrastructure.
- Seven Worker tests, nine verifier self-tests and 47 CLI tests passed. The existing Android chunk transport was exercised against a simulator. No physical phone was used.
- Restore was exercised in an isolated runtime with a test bucket. No destructive restore was performed on the deployed instance.
- These checks do not certify every Immich workflow. Physical mobile backup, passkeys, OAuth provider configuration, SMTP delivery, casting, face-identification quality, third-party plugins and external filesystem libraries need separate validation for their respective environments.
