import hashlib
import json
import time

from client import check, eventually, summary
from media import MIB, inspect


def upload(client, fixture, duplicate=None):
    body, headers = fixture.multipart()
    result = client.call("POST", "/assets", body, headers=headers, expect=200 if duplicate else 201)
    if duplicate:
        check(
            result["status"] == "duplicate" and result["id"] == duplicate, "duplicate did not resolve to original"
        )
    else:
        check(result["status"] == "created", "upload was not created")
    return result["id"]


def chunked(client, fixture, timeout, *, peer=None, sidecar=False):
    path = "/chunked-upload/" + fixture.hex
    finish = {
        "originalFileName": fixture.path.name,
        "size": fixture.size,
        "fields": fixture.fields,
        "checksum": fixture.hex,
    }
    timings = []

    def put(offset, data, expected, *, status=200, api=client, suffix="", length=fixture.size):
        headers = {
            "Content-Type": "application/octet-stream",
            "Upload-Length": str(length),
            "Upload-Offset": str(offset),
        }
        start = time.monotonic()
        _, _, raw = api.request("PUT", path + suffix, data, headers=headers, expect=status)
        if data and status == 200 and not suffix:
            timings.append(time.monotonic() - start)
        if expected is not None:
            check(json.loads(raw)["size"] == expected, f"incorrect chunk offset, expected {expected}")

    put(0, b"", 0)
    if sidecar:
        put(fixture.size, b"x", None, status=400)
        put(0, fixture.path.read_bytes(), fixture.size)
        client.call("POST", path + "/finish", finish | {"checksum": "0" * 40}, expect=400)
        put(0, b"", 0)
        xmp = (
            b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
            b'<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4"/>'
            b"</rdf:RDF></x:xmpmeta>"
        )
        put(0, xmp, len(xmp), suffix="/sidecar", length=len(xmp))
        finish["sidecar"] = {"size": len(xmp), "checksum": hashlib.sha1(xmp).hexdigest()}

    timings.clear()
    step = min(8 * MIB, fixture.size // 2)
    start = time.monotonic()
    with fixture.path.open("rb") as source:
        offset = step
        put(0, source.read(step), offset)
        client.close()
        put(0, b"", offset, status=409)
        put(0, b"x", offset, status=409)
        if peer:
            put(0, b"", 0, api=peer)
            peer.call("POST", path + "/finish", finish, expect=(404, 409))
        _, _, raw = client.request("POST", path + "/finish", finish, expect=409)
        check(json.loads(raw)["size"] == offset, "incomplete finish lost offset")
        while data := source.read(step):
            put(offset, data, offset + len(data))
            offset += len(data)
        check(offset == fixture.size, "upload incomplete")

    def complete():
        status, _, raw = client.request("POST", path + "/finish", finish, expect=(200, 201, 202))
        result = json.loads(raw)
        if status == 202:
            check(result["status"] == "processing", "unexpected pending finish response")
            return None
        check((status, result["status"]) in ((201, "created"), (200, "duplicate")), "incorrect finish status")
        return result

    t_finish = time.monotonic()
    result = eventually("chunk finalization", complete, timeout)
    check(result["status"] == "created", "fresh upload was marked duplicate")
    duration = time.monotonic() - start
    client.close()
    retry = eventually("idempotent finish", complete, timeout)
    check(retry["id"] == result["id"], "finish retry created another asset")
    return result["id"], {
        "bytes": fixture.size,
        "puts": len(timings),
        "puts_s": round(sum(timings), 3),
        "raw_MiB_s": round(fixture.size / MIB / sum(timings), 2),
        "resume_s": round(t_finish - start - sum(timings), 3),
        "finish_s": round(start + duration - t_finish, 3),
        "MiB_s": round(fixture.size / MIB / duration, 2),
        **summary(timings),
    }


def verify_original(client, asset, fixture):
    path = f"/assets/{asset}/original"
    dest = fixture.path.with_suffix(".download")
    start = time.monotonic()
    client.request("GET", path, dest=dest)
    duration = time.monotonic() - start
    with dest.open("rb") as data:
        check(
            dest.stat().st_size == fixture.size and hashlib.file_digest(data, "sha256").digest() == fixture.sha256,
            "original length or SHA-256 mismatch",
        )
    dest.unlink()
    with fixture.path.open("rb") as source:
        for first in (0, fixture.size - 4096):
            last = first + 4095
            _, headers, data = client.request("GET", path, headers={"Range": f"bytes={first}-{last}"}, expect=206)
            source.seek(first)
            check(
                headers.get("Content-Range") == f"bytes {first}-{last}/{fixture.size}"
                and data == source.read(4096),
                "incorrect range response",
            )
    return round(fixture.size / MIB / duration, 2)


def derivatives(client, asset, fixture, timeout):
    sizes = []
    for size in ("thumbnail", "preview"):
        dest = fixture.path.with_suffix("." + size)

        def fetch(size=size, dest=dest):
            status, headers, _ = client.request(
                "GET", f"/assets/{asset}/thumbnail", query={"size": size}, dest=dest, expect=(200, 404)
            )
            if status == 200:
                check(headers.get_content_type().startswith("image/"), "non-image derivative")
                return inspect(dest)

        stream = eventually(size, fetch, timeout)
        sizes.append(stream["width"])
        check(hashlib.sha256(dest.read_bytes()).digest() != fixture.sha256, "derivative was the original")
    check(0 < sizes[0] < sizes[1], "invalid thumbnail or preview dimensions")


def playback(client, asset, fixture, timeout):
    path = f"/assets/{asset}/video/playback"

    def transcoded():
        _, headers, data = client.request("GET", path, headers={"Range": "bytes=0-4095"}, expect=206)
        check(headers.get_content_type().startswith("video/") and len(data) == 4096, "invalid playback range")
        with fixture.path.open("rb") as source:
            return data != source.read(4096)

    eventually("video transcode", transcoded, timeout)
    dest = fixture.path.with_suffix(".mp4")
    client.request("GET", path, dest=dest)
    stream = inspect(dest)
    check(stream["codec_name"] != "mjpeg" and stream["width"] > 0, "playback still contains MJPEG")
    return stream["codec_name"]
