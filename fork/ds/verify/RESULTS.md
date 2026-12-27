# Durable Stack verification, 2026-12-27

The v4.0.1 release uses the server at `b2d59f569`, the upstream v4.0.1 ML image and the fork web build. The public endpoint reported v4.0.1, the expected source revision and S3 storage. The existing original downloaded byte for byte after the migration and subsequent restarts.

All 19 [live groups](README.md) passed on the final release. All 19 queues drained without failures. After the test accounts were removed, the server reported zero missing files, untracked files or checksum mismatches. SQLite passed its quick check and foreign-key check. No incomplete uploads remained.

## Recovery and compatibility

- The migration was rehearsed on a copy of the running database. The test suite also checks that a migrated database preserves album membership and matches the fresh schema.
- Downloaded and gzip-checked the pre-upgrade and v4 snapshots. Restored a v4 backup from S3 into a scratch SQLite database using the deployed restore code. The integrity and foreign-key checks passed, setup was complete and the single original matched its recorded checksum. The live database was never replaced.
- During the upgrade the server initially tried to start the PostgreSQL backup coordinator. Once that was corrected, the web page briefly offered initial setup until the missing v4 setup record was populated. Confirmed one administrator and a working login screen. The migration now creates this record for existing installations.
- Chromium uploaded JPEG, WebP, PNG and a 108,000,152-byte TIFF using the web app. All four original downloads matched SHA-256 and all four previews loaded. The TIFF went through the fork's chunked endpoint in 14 parts.
- An intermediate run passed all 19 request groups but recorded two background failures. A prediction received HTTP 502 and a storage job could no longer select its asset. Both referenced assets were gone after test cleanup. Archived the two job records before clearing them. The new server retries transient ML requests and checks whether a missing storage job target was removed, trashed or hidden. An active asset with missing metadata still fails.
- 3,124 server tests passed, with one expected failure and one skip. TypeScript, 1,119 web Chromium tests, 47 CLI tests and seven Worker tests passed. The mocked Playwright run passed 430 of 432 initially. Both timeouts passed in a serial rerun of the 25 selection tests. The live admin smoke check passed 93 checks.

## Measured transfer rates

A single client used the same public Cloudflare route before and after the upgrade. The workload used a synthetic MOV of about 113 MB, four concurrent readers and 400 API requests. Each upload includes resumption and finalization. Downloads were checked with SHA-256. These are individual runs on a shared cluster with a tiny library.

| Metric | 3.4.2 baseline | 4.0.1 final |
| --- | ---: | ---: |
| Fork chunked upload, MiB/s | 10.80 | 14.49 |
| Original download, MiB/s | 15.99 | 33.64 |
| Native v4 upload, MiB/s | n/a | 14.05 |
| Original download after native upload, MiB/s | n/a | 43.50 |
| Mixed reads per second | 108.70 | 117.92 |
| Median read, ms | 34.0 | 32.5 |
| p95 read, ms | 52.4 | 42.3 |
| p99 read, ms | 95.8 | 50.6 |
| Concurrent JPEG uploads per second | 1.29 | 2.96 |

The final fork protocol run uploaded 113,762,644 bytes. Fourteen successful PUTs took 4.97 seconds at 21.83 MiB/s. Resume checks added 0.214 seconds and finalization added 2.301 seconds. The v4 protocol transferred 113,807,563 bytes. Each original matched SHA-256. The baseline was collected on the same day. The earlier 3.4.2 run below measured 12.92 up and 20.04 down, illustrating run-to-run variation.

The fork's upload streams bytes into local staging and publishes the completed original to the bucket before it acknowledges success. In two earlier v4 runs the data PUTs alone reached 15.56 and 19.84 MiB/s. Finalization took another 2.26 and 3.23 seconds respectively. Four concurrent byte ranges on one already processed MOV reached 35.07 to 51.22 MiB/s across four trials. The standard client does not automatically issue those parallel requests. Measurements vary with network path, cache state and concurrent work.

## Limits

These tests do not establish that the service can be the sole copy of irreplaceable media. SQLite and the media objects have separate lifecycles. Replication does not protect against coordinated deletion or corruption. The database backup excludes originals, and snapshots in the media bucket share its failure domain. Keep independent, versioned backups of both media and metadata, including an offline or immutable copy, and test recovery from those copies. Large-library scaling, physical machine or site loss, native phone background backup, external identity providers, mail delivery and face matching accuracy remain unverified.

---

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
