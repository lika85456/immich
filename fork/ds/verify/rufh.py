import hashlib
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor

from client import check
from media import MIB, video
from uploads import derivatives, playback, verify_original


def start_headers(f):
    return {
        "Content-Type": "application/octet-stream",
        "Repr-Digest": f"sha=:{f.checksum}:",
        "X-Immich-Asset-Data": (
            f'original-file-name="{f.path.name}", file-created-at="{f.fields["fileCreatedAt"]}", '
            f'file-modified-at="{f.fields["fileModifiedAt"]}"'
        ),
        "Upload-Length": str(f.size),
        "Upload-Complete": "?0",
    }


def start(api, headers, data):
    _, h, _ = api.request("POST", "/uploads", data, headers=headers, expect=201)
    route = h.get("Location", "")
    check(
        re.fullmatch(r"/api/uploads/[a-f0-9-]{36}", route) and h.get("Upload-Complete") == "?0",
        "incomplete start metadata",
    )
    return route[4:]


def append(api, path, size, data, offset, done, status):
    headers = {
        "Content-Type": "application/partial-upload",
        "Upload-Complete": "?1" if done else "?0",
        "Upload-Length": str(size),
        "Upload-Offset": str(offset),
    }
    _, h, result = api.request("PATCH", path, data, headers=headers, expect=status)
    if status == 409:
        check(h.get("Upload-Offset") == str(8 * MIB), "incorrect conflict response")
    elif status == 204:
        check(
            h.get("Upload-Offset") == str(offset + len(data)) and h.get("Upload-Complete") == "?0",
            "incorrect append receipt",
        )
    else:
        check(h.get("Upload-Complete") == "?1", "incorrect completion receipt")
        return json.loads(result)


def resumable(ctx):
    f = video(ctx.folder, True)
    api = ctx.api
    step = 8 * MIB
    headers = start_headers(f) | {"Upload-Draft-Interop-Version": "11"}

    def head(path, offset, done):
        _, h, _ = api.request("HEAD", path, expect=204)
        check(
            h.get("Upload-Offset") == str(offset)
            and h.get("Upload-Length") == str(f.size)
            and h.get("Upload-Complete") == ("?1" if done else "?0"),
            "incorrect upload status",
        )

    with f.path.open("rb") as source:
        first = source.read(step)
        path = start(api, headers, first[:4096])
        head(path, 4096, False)
        api.request("DELETE", path, expect=204)
        api.request("HEAD", path, expect=404)
        started = time.monotonic()
        current = start(api, headers, first)
        check(path != current, "cancelled upload resurrected")
        api.close()
        head(current, step, False)
        append(api, current, f.size, b"", 0, False, 409)
        head(current, step, False)
        offset = step
        count = 1
        while data := source.read(step):
            count += 1
            done = offset + len(data) == f.size
            result = append(api, current, f.size, data, offset, done, 200 if done else 204)
            offset += len(data)
        elapsed = time.monotonic() - started
    check(
        result["id"] == current.rsplit("/", 1)[1] and result["status"] == "created",
        "incorrect creation response",
    )
    head(current, f.size, True)
    _, h, raw = api.request("POST", "/uploads", b"", headers=headers, expect=200)
    duplicate = json.loads(raw)
    check(
        h.get("Upload-Complete") == "?1"
        and duplicate["status"] == "duplicate"
        and duplicate["id"] == result["id"],
        "duplicate not detected",
    )
    rate = verify_original(api, result["id"], f)
    derivatives(api, result["id"], f, ctx.timeout)
    codec = playback(api, result["id"], f, ctx.timeout)
    return {
        "bytes": f.size,
        "requests": count,
        "MiB_s": round(f.size / MIB / elapsed, 2),
        "download_MiB_s": rate,
        "codec": codec,
        "cancel": True,
        "resume": True,
        "stale_offset": True,
        "duplicate": True,
        "sha256": True,
    }


def range_rates(api, asset, f):
    rates = {}
    for n in (1, 4, 1, 4):

        def part(i, count=n):
            first = i * f.size // count
            last = (i + 1) * f.size // count - 1
            _, headers, data = api.request(
                "GET", f"/assets/{asset}/original", headers={"Range": f"bytes={first}-{last}"}, expect=206
            )
            check(
                headers.get("Content-Range") == f"bytes {first}-{last}/{f.size}", "incorrect parallel range"
            )
            return data

        t = time.monotonic()
        with ThreadPoolExecutor(max_workers=n) as pool:
            parts = list(pool.map(part, range(n)))
        dt = time.monotonic() - t
        digest = hashlib.sha256()
        for block in parts:
            digest.update(block)
        check(digest.digest() == f.sha256, "parallel range hash mismatch")
        rates.setdefault(n, []).append(round(f.size / MIB / dt, 2))
    return rates
