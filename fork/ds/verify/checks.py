import hashlib
import io
import json
import secrets
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor

from client import Client, Failure, check, eventually, summary
from media import GPS, TAKEN, inspect, photo, video
from rufh import append, range_rates, resumable, start, start_headers
from uploads import chunked, derivatives, playback, upload, verify_original

DENIED = (400, 403, 404)


def ids(items):
    return {item["id"] for item in items}


def search(client, **filters):
    return ids(client.call("POST", "/search/metadata", {"filter": filters})["assets"]["items"])


def metadata(ctx, asset, fixture):
    def ready():
        data = ctx.api.get(f"/assets/{asset}")
        if data.get("thumbhash") and (data.get("exifInfo") or {}).get("fileSizeInByte"):
            return data

    data = eventually("metadata and thumbhash", ready, ctx.timeout)
    exif = data["exifInfo"]
    check(
        data["checksum"] == fixture.checksum and data["originalFileName"] == fixture.path.name,
        "asset checksum or filename mismatch",
    )
    check(exif["fileSizeInByte"] == fixture.size, "incorrect indexed file size")
    if fixture.path.suffix == ".jpg":
        check(data["type"] == "IMAGE" and (data["width"], data["height"]) == (1280, 800), "image properties")
        check(exif["make"] == "DSVerify" and exif["model"] == "Test Camera", "camera EXIF")
        check(data["fileCreatedAt"].startswith(TAKEN[:19]), "capture date did not override upload date")
        check(abs(exif["latitude"] - GPS[0]) < 0.0001 and abs(exif["longitude"] - GPS[1]) < 0.0001, "GPS EXIF")
    else:
        check(data["type"] == "VIDEO" and data["duration"] > 0 and data["width"] == 1280, "video metadata")
    return data


def v4image(ctx):
    f = photo(ctx.folder)
    data = f.path.read_bytes()
    api = ctx.api
    headers = start_headers(f)
    api.request(
        "POST",
        "/uploads",
        data[:-1] + bytes([data[-1] ^ 1]),
        headers=headers | {"Upload-Complete": "?1"},
        expect=400,
    )
    path = start(api, headers, data[:4096])
    xmp = (
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        b'<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4"/>'
        b"</rdf:RDF></x:xmpmeta>"
    )
    api.request("PUT", path + "/sidecar", xmp, headers={"Content-Type": "application/xml"}, expect=204)
    result = append(api, path, f.size, data[4096:], 4096, True, 200)
    check(result["status"] == "created", "image did not recover from checksum rejection")
    verify_original(api, result["id"], f)
    check(metadata(ctx, result["id"], f)["exifInfo"]["rating"] == 4, "v4 XMP rating missing")
    return {"checksum_rejection": True, "reupload": True, "xmp": True, "sha256": True}


def image(ctx):
    f = photo(ctx.folder)
    api = ctx.api
    body = {"assets": [{"id": "test", "checksum": f.hex}]}
    check(api.call("POST", "/assets/bulk-upload-check", body)["results"][0]["action"] == "accept", "preflight")
    asset = upload(api, f)
    upload(api, f, duplicate=asset)
    duplicate = api.call("POST", "/assets/bulk-upload-check", body)["results"][0]
    check(
        duplicate["action"] == "reject" and duplicate["reason"] == "duplicate" and duplicate["assetId"] == asset,
        "bulk duplicate detection",
    )
    metadata(ctx, asset, f)
    derivatives(api, asset, f, ctx.timeout)
    return {"download_MiB_s": verify_original(api, asset, f)}


def chunks(ctx):
    f = photo(ctx.folder)
    asset, metrics = chunked(ctx.api, f, ctx.timeout, peer=ctx.peer, sidecar=True)
    check(metadata(ctx, asset, f)["exifInfo"]["rating"] == 4, "XMP sidecar rating missing")
    verify_original(ctx.api, asset, f)
    return metrics


def gateway(ctx):
    api = ctx.api
    f = photo(ctx.folder)
    asset = upload(api, f)
    path = "/assets/" + asset + "/original"
    _, headers, data = api.request("HEAD", path)
    check(not data and int(headers["Content-Length"]) == f.size, "HEAD size mismatch")
    check(
        "x-immich-object-key" not in headers and "private" in headers.get("Cache-Control", ""),
        "unprotected media response or internal key exposed",
    )
    etag = headers.get("ETag")
    check(etag and headers.get("Accept-Ranges") == "bytes", "missing validators or range support")
    _, _, data = api.request("GET", path, headers={"If-None-Match": etag}, expect=304)
    check(not data, "conditional GET returned data")
    _, headers, data = api.request("GET", path, headers={"Range": f"bytes={f.size}-"}, expect=416)
    check(headers.get("Content-Range") == f"bytes */{f.size}" and not data, "unsatisfiable range")
    _, headers, data = api.request("GET", path, headers={"Range": "bytes=0-10", "If-Range": '"stale"'})
    check(hashlib.sha256(data).digest() == f.sha256 and "x-immich-object-key" not in headers, "stale If-Range")
    ctx.public.call("GET", path, expect=401)


def movie(ctx, large=False):
    f = video(ctx.folder, large)
    if large:
        asset, metrics = chunked(ctx.api, f, ctx.timeout)
    else:
        asset, metrics = upload(ctx.api, f), {"bytes": f.size}
    metrics["download_MiB_s"] = verify_original(ctx.api, asset, f)
    metadata(ctx, asset, f)
    derivatives(ctx.api, asset, f, ctx.timeout)
    metrics["codec"] = playback(ctx.api, asset, f, ctx.timeout)
    if large:
        metrics["range_MiB_s"] = range_rates(ctx.api, asset, f)
    return metrics


def timeline(ctx):
    api = ctx.api
    f = photo(ctx.folder)
    asset = upload(api, f)
    metadata(ctx, asset, f)
    path = "/assets/" + asset
    api.call("PUT", path, {"isFavorite": True, "description": f.path.stem, "rating": 5})
    row = api.get(path)
    check(
        row["isFavorite"] and row["exifInfo"]["rating"] == 5 and row["exifInfo"]["description"] == f.path.stem,
        "metadata edit readback",
    )
    filters = {
        "originalFileName": {"eq": f.path.name},
        "isFavorite": {"eq": True},
        "rating": {"gte": 5},
        "make": {"eq": "DSVerify"},
    }
    check(search(api, **filters) == {asset}, "structured metadata search")
    check(not search(api, **(filters | {"rating": {"lt": 5}})), "search ignored rating")
    check(
        ids(api.call("POST", "/search/metadata", {"checksum": f.checksum})["assets"]["items"]) == {asset},
        "legacy checksum search",
    )
    markers = api.get("/map/markers", isFavorite="true")
    check(
        any(
            m["id"] == asset and abs(m["lat"] - GPS[0]) < 0.0001 and abs(m["lon"] - GPS[1]) < 0.0001
            for m in markers
        ),
        "marker missing or misplaced",
    )

    def bucket(**query):
        buckets = api.get("/timeline/buckets", **query)
        month = next((b for b in buckets if b["timeBucket"].startswith("2024-06")), None)
        if not month:
            return []
        rows = api.get("/timeline/bucket", timeBucket=month["timeBucket"], withCoordinates="true", **query)
        check(len(rows["id"]) == month["count"], "timeline count mismatch")
        if asset in rows["id"]:
            i = rows["id"].index(asset)
            check(
                rows["isImage"][i] and rows["isFavorite"][i] and abs(rows["latitude"][i] - GPS[0]) < 0.0001,
                "timeline column alignment",
            )
        return rows["id"]

    check(asset in bucket(visibility="timeline", isFavorite="true", bbox="14,50,15,51"), "timeline inclusion")
    check(asset not in bucket(visibility="timeline", bbox="0,0,1,1"), "timeline bounding box ignored")
    api.call("PUT", path, {"visibility": "archive"})
    check(
        asset in bucket(visibility="archive") and asset not in bucket(visibility="timeline"), "archive visibility"
    )
    api.call("PUT", "/assets", {"ids": [asset], "visibility": "timeline"}, expect=204)
    api.call("DELETE", "/assets", {"ids": [asset]}, expect=204)
    check(
        api.get(path)["isTrashed"]
        and asset in bucket(isTrashed="true")
        and asset not in bucket(visibility="timeline"),
        "trash visibility",
    )
    check(api.call("POST", "/trash/restore/assets", {"ids": [asset]})["count"] == 1, "restore count")
    check(not api.get(path)["isTrashed"] and asset in bucket(visibility="timeline"), "restore visibility")
    verify_original(api, asset, f)


def library(ctx):
    api = ctx.api
    fixtures = [photo(ctx.folder) for _ in range(2)]
    assets = [upload(api, f) for f in fixtures]
    for asset, f in zip(assets, fixtures):
        metadata(ctx, asset, f)
    tag = api.call("POST", "/tags", {"name": "verify-" + ctx.run}, expect=201)["id"]
    path = "/tags/" + tag
    api.call("PUT", path + "/assets", {"ids": assets})
    check(search(api, tagIds={"all": [tag]}) == set(assets), "tag membership")
    query = {"filter": {"tagIds": {"all": [tag]}}, "size": 1}
    first = api.call("POST", "/search/metadata", query)["assets"]
    check(len(first["items"]) == 1 and first["nextCursor"], "missing search cursor")
    last = api.call("POST", "/search/metadata", query | {"cursor": first["nextCursor"]})["assets"]
    check(not last["nextCursor"] and ids(first["items"] + last["items"]) == set(assets), "search pagination")
    api.call("DELETE", path + "/assets", {"ids": assets[:1]})
    check(search(api, tagIds={"any": [tag]}) == {assets[1]}, "tag removal")
    api.call("DELETE", path, expect=204)
    stack = api.call("POST", "/stacks", {"assetIds": assets}, expect=201)
    check(stack["primaryAssetId"] == assets[0] and ids(stack["assets"]) == set(assets), "stack membership")
    path = "/stacks/" + stack["id"]
    api.call("PUT", path, {"primaryAssetId": assets[1]})
    check(api.get(path)["primaryAssetId"] == assets[1], "stack primary update")
    api.call("DELETE", path, expect=204)
    info = api.call("POST", "/download/info", {"assetIds": assets}, expect=201)
    check(
        info["totalSize"] == sum(f.size for f in fixtures) and set(info["archives"][0]["assetIds"]) == set(assets),
        "archive manifest",
    )
    _, _, data = api.request("POST", "/download/archive", {"assetIds": assets})
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        check(len(archive.infolist()) == len(fixtures), "unexpected ZIP entry count")
        for f in fixtures:
            check(hashlib.sha256(archive.read(f.path.name)).digest() == f.sha256, "ZIP bytes differ")


def sharing(ctx):
    api, peer = ctx.api, ctx.peer
    f = photo(ctx.folder)
    asset = upload(api, f)
    metadata(ctx, asset, f)
    hidden = upload(api, photo(ctx.folder))
    path = "/assets/" + asset
    peer.call("GET", path, expect=DENIED)
    peer.call("GET", path + "/original", expect=DENIED)
    peer.call("PUT", path, {"isFavorite": True}, expect=DENIED)
    check(not search(peer, id={"eq": asset}), "private asset leaked into search")
    album = api.call("POST", "/albums", {"albumName": ctx.run}, expect=201)["id"]
    route = "/albums/" + album
    api.call("PUT", route + "/assets", {"ids": [asset]})
    peer.call("GET", route, expect=DENIED)
    user = peer.get("/users/me")["id"]
    api.call("PUT", route + "/users", {"albumUsers": [{"userId": user, "role": "viewer"}]})
    check(
        peer.get(route)["assetCount"] == 1 and ids(peer.get(route + "/map-markers")) == {asset},
        "viewer album membership",
    )
    verify_original(peer, asset, f)
    peer.call("PATCH", route, {"albumName": "forbidden"}, expect=DENIED)
    peer.call("GET", "/assets/" + hidden, expect=DENIED)
    comment = peer.call(
        "POST", "/activities", {"type": "comment", "albumId": album, "comment": ctx.run}, expect=201
    )
    check(comment["id"] in ids(api.get("/activities", albumId=album)), "shared activity")
    peer.call("DELETE", "/activities/" + comment["id"], expect=204)
    api.call("PUT", route + "/user/" + user, {"role": "editor"}, expect=204)
    peer.call("PATCH", route, {"albumName": "updated"})
    check(api.get(route)["albumName"] == "updated", "editor role change")
    api.call("DELETE", route + "/user/" + user, expect=204)
    peer.call("GET", path, expect=DENIED)
    link = api.call(
        "POST",
        "/shared-links",
        {"type": "ALBUM", "albumId": album, "allowDownload": False, "allowUpload": False, "showMetadata": False},
        expect=201,
    )
    guest = Client(api.server, {"x-immich-share-key": link["key"]}, api.timeout)
    link_path = "/shared-links/" + link["id"]
    try:
        check(guest.get("/shared-links/me")["album"]["id"] == album, "guest album")
        check(not guest.get(path).get("exifInfo"), "hidden metadata leaked")
        guest.call("GET", path + "/original", expect=DENIED)
        guest.call(
            "PUT",
            "/chunked-upload/" + f.hex,
            b"",
            expect=(400, 401, 403),
            headers={
                "Upload-Length": str(f.size),
                "Upload-Offset": "0",
                "Content-Type": "application/octet-stream",
            },
        )
        guest.call("GET", "/assets/" + hidden, expect=DENIED)
        api.call("PATCH", link_path, {"allowDownload": True})
        verify_original(guest, asset, f)
    finally:
        api.call("DELETE", link_path, expect=204)
    guest.call("GET", "/shared-links/me", expect=401)
    guest.close()
    api.call("DELETE", route + "/assets", {"ids": [asset]})
    check(api.get(route)["assetCount"] == 0, "album asset removal")
    api.call("DELETE", route, expect=204)


def permissions(ctx):
    api = ctx.api
    ctx.public.call("GET", "/users/me", expect=401)
    api.call("GET", "/admin/users", expect=403)
    asset = upload(api, photo(ctx.folder))
    path = "/assets/" + asset
    result = api.call("POST", "/api-keys", {"name": ctx.run, "permissions": ["asset.read"]}, expect=201)
    key = Client(api.server, {"x-api-key": result["secret"]}, api.timeout)
    try:
        check(key.get(path)["id"] == asset, "scoped API key read")
        key.call("PUT", path, {"isFavorite": True}, expect=403)
        key.call("GET", path + "/original", expect=403)
    finally:
        api.call("DELETE", "/api-keys/" + result["id"], expect=204)
    key.call("GET", path, expect=401)
    key.close()
    check(not api.get(path)["isFavorite"], "denied write had side effects")


def edits(ctx):
    api = ctx.api
    f = photo(ctx.folder)
    asset = upload(api, f)
    metadata(ctx, asset, f)
    path = "/assets/" + asset
    api.call("PUT", path + "/edits", {"edits": [{"action": "rotate", "parameters": {"angle": 45}}]}, expect=400)
    changes = [
        {"action": "crop", "parameters": {"x": 0, "y": 0, "width": 640, "height": 400}},
        {"action": "rotate", "parameters": {"angle": 90}},
    ]
    api.call("PUT", path + "/edits", {"edits": changes})
    readback = api.get(path + "/edits")["edits"]
    check([{k: e[k] for k in ("action", "parameters")} for e in readback] == changes, "edit readback")
    dest = f.path.with_suffix(".edited")

    def rendered():
        api.request("GET", path + "/original", query={"edited": "true"}, dest=dest)
        stream = inspect(dest)
        return (stream["width"], stream["height"]) == (400, 640)

    eventually("rendered crop and rotation", rendered, ctx.timeout)
    verify_original(api, asset, f)
    api.call("DELETE", path + "/edits", expect=204)
    check(not api.get(path + "/edits")["edits"], "edit reset")
    eventually("original after edit reset", lambda: not api.get(path)["isEdited"], ctx.timeout)
    verify_original(api, asset, f)


def events(ctx):
    import socket

    from websockets.sync.client import connect

    api, server = ctx.api, ctx.api.server
    f = photo(ctx.folder)
    secure = server.scheme == "https"
    url = ("wss://" if secure else "ws://") + server.netloc + "/api/socket.io/?EIO=4&transport=websocket"
    with (
        socket.create_connection((server.hostname, server.port or (443 if secure else 80)), timeout=20) as sock,
        connect(url, sock=sock, proxy=None, additional_headers=api.headers, open_timeout=20) as ws,
    ):
        check(ws.recv(timeout=20).startswith("0"), "missing Engine.IO open")
        ws.send("40")

        def wait(name, asset=None):
            deadline = time.monotonic() + ctx.timeout
            while (remaining := deadline - time.monotonic()) > 0:
                try:
                    frame = ws.recv(timeout=remaining)
                except TimeoutError:
                    break
                if frame == "2":
                    ws.send("3")
                elif frame.startswith("42"):
                    event, *args = json.loads(frame[2:])
                    check(event != "error", "Socket.IO authentication failed")
                    if event == name and (
                        not asset
                        or (
                            args
                            and (args[0].get("id") == asset if isinstance(args[0], dict) else asset in args[0])
                        )
                    ):
                        return
                elif frame.startswith(("41", "44")):
                    raise Failure("Socket.IO disconnected")
            raise Failure(f"missing live event {name}")

        wait("on_server_version")
        start = time.monotonic()
        asset = upload(api, f)
        wait("on_upload_success", asset)
        latency = round(time.monotonic() - start, 2)
        api.call("DELETE", "/assets", {"ids": [asset]}, expect=204)
        wait("on_asset_trash", asset)
        api.call("POST", "/trash/restore/assets", {"ids": [asset]})
        wait("on_asset_restore", asset)
        return {"upload_to_event_s": latency}


def ml(ctx):
    api = ctx.api
    check(api.get("/server/features")["smartSearch"], "smart search disabled")
    f = photo(ctx.folder)
    asset = upload(api, f)
    start = time.monotonic()

    def indexed():
        status, _, raw = api.request("POST", "/search/smart", {"queryAssetId": asset}, expect=(200, 400))
        if status == 200:
            return asset in ids(json.loads(raw)["assets"]["items"])

    eventually("image embedding and similarity retrieval", indexed, ctx.timeout)
    latency = round(time.monotonic() - start, 2)
    result = api.call("POST", "/search/smart", {"query": "colorful television test pattern", "size": 100})
    check(asset in ids(result["assets"]["items"]), "text search missed indexed asset")
    check(isinstance(api.get("/people")["people"], list), "people endpoint")
    return {"embedding_s": latency}


def ocr(ctx):
    api = ctx.api
    check(api.get("/server/features")["ocr"], "OCR disabled")
    asset = upload(api, photo(ctx.folder, text=True))
    start = time.monotonic()

    def recognized():
        boxes = api.get(f"/assets/{asset}/ocr")
        return any(
            box["assetId"] == asset and "SUNSHINE" in box["text"].upper() and box["textScore"] > 0 for box in boxes
        )

    eventually("OCR text and confidence", recognized, ctx.timeout)
    result = api.call("POST", "/search/metadata", {"ocr": "SUNSHINE"})
    check(asset in ids(result["assets"]["items"]), "OCR index missed recognized word")
    return {"ocr_s": round(time.monotonic() - start, 2)}


def account(ctx):
    api = ctx.api
    me = api.get("/users/me")
    check(not me["isAdmin"], "ordinary account required")
    preferences = "/users/me/preferences"
    previous = api.get(preferences)
    ratings = {"enabled": not previous["ratings"]["enabled"]}
    api.call("PUT", preferences, {"ratings": ratings})
    check(api.get(preferences) == previous | {"ratings": ratings}, "preference update changed unrelated settings")
    api.call("PUT", preferences, {"ratings": previous["ratings"]})
    check(api.get(preferences) == previous, "preference reset")

    profile = "/users/profile-image"
    avatar = f"/users/{me['id']}/profile-image"
    api.request("GET", avatar, expect=404)
    digests = set()
    for _ in range(2):
        source = photo(ctx.folder)
        boundary = secrets.token_hex(16)
        body = (
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{source.path.name}"\r\n'
            "Content-Type: image/jpeg\r\n\r\n"
        ).encode() + source.path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
        headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
        result = api.call("POST", profile, body, headers=headers, expect=201)
        check(result["userId"] == me["id"] and result["profileImagePath"], "profile update")
        dest = source.path.with_suffix(".avatar")
        _, headers, _ = api.request("GET", avatar, dest=dest)
        check(headers.get_content_type().startswith("image/") and inspect(dest)["width"] > 0, "avatar decode")
        digests.add(hashlib.sha256(dest.read_bytes()).digest())
    check(len(digests) == 2, "stale avatar after replacement")
    api.call("DELETE", profile, expect=204)
    api.request("GET", avatar, expect=404)
    check(not api.get("/users/me")["profileImagePath"], "profile removal")

    def taken():
        day = TAKEN[:10]
        result = api.get("/users/me/calendar-heatmap", **{"type": "Taken", "from": day, "to": day})
        check(result["series"] == [{"date": day, "count": result["totalCount"]}], "calendar count")
        return result["totalCount"]

    stats = "/assets/statistics"
    before = api.get(stats)
    count = taken()
    fixture = photo(ctx.folder)
    asset = upload(api, fixture)
    path = "/assets/" + asset
    metadata(ctx, asset, fixture)
    after = api.get(stats)
    check(after["images"] == before["images"] + 1 and after["total"] == before["total"] + 1, "image count")
    check(taken() == count + 1, "capture date heatmap")

    def unlock(pin):
        api.call("POST", "/auth/session/unlock", {"pinCode": pin}, expect=204)
        status = api.get("/auth/status")
        check(status["isElevated"] and status["pinExpiresAt"], "session unlock")

    pin = f"{secrets.randbelow(10**6):06d}"
    next_pin = f"{(int(pin) + secrets.randbelow(999999) + 1) % 10**6:06d}"
    api.call("POST", "/auth/pin-code", {"pinCode": pin}, expect=204)
    unlock(pin)
    api.call("PUT", "/assets", {"ids": [asset], "visibility": "locked"}, expect=204)
    check(api.get(path)["visibility"] == "locked", "move to locked folder")
    check(api.get(stats, visibility="locked")["images"] == 1 and api.get(stats) == before, "locked count")
    api.call("POST", "/auth/session/lock", expect=204)
    check(not api.get("/auth/status")["isElevated"], "session lock")
    api.request("GET", stats, query={"visibility": "locked"}, expect=401)
    for suffix in ("", "/original", "/thumbnail"):
        api.request("GET", path + suffix, expect=DENIED)
    check(asset not in search(api, id={"eq": asset}), "locked photo visible in normal search")
    api.call("PUT", "/auth/pin-code", {"pinCode": pin, "newPinCode": next_pin}, expect=204)
    unlock(next_pin)
    verify_original(api, asset, fixture)
    api.call("PUT", "/assets", {"ids": [asset], "visibility": "timeline"}, expect=204)
    api.call("DELETE", "/auth/pin-code", {"pinCode": next_pin}, expect=204)
    status = api.get("/auth/status")
    check(not status["pinCode"] and not status["isElevated"], "PIN reset did not lock session")
    check(api.get(path)["visibility"] == "timeline" and api.get(stats) == after, "restore from locked folder")


def sync(ctx, v4=False):
    api = ctx.api
    types = [
        "AuthUsersV2", "UsersV1", "PartnersV1", "AssetsV2", "StacksV1", "PartnerAssetsV2",
        "PartnerStacksV1", "AlbumAssetsV2", "AlbumsV2", "AlbumUsersV1", "AlbumToAssetsV1",
        "AssetExifsV1", "AlbumAssetExifsV1", "AssetOcrV1", "PartnerAssetExifsV1", "MemoriesV2",
        "MemoryToAssetsV2", "PeopleV1", "AssetFacesV3", "UserMetadataV1", "AssetMetadataV1", "AssetEditsV1",
    ]

    if v4:
        types[types.index("AlbumsV2")] = "AlbumsV3"
        types.append("PendingResetV1")

    def stream(reset=False):
        body = {"types": types, "reset": reset}
        _, headers, raw = api.request("POST", "/sync/stream", body)
        check(headers.get_content_type() == "application/jsonlines+json", "unexpected sync content type")
        rows = [json.loads(line) for line in raw.splitlines()]
        check(rows and rows[-1]["type"] == "SyncCompleteV1", "incomplete sync")
        return rows

    def acknowledge(rows):
        acks = [r["ack"] for r in rows]
        api.call("POST", "/sync/ack", {"acks": acks}, expect=204)
        check(acks[-1] in {r["ack"] for r in api.get("/sync/ack")}, "missing sync checkpoint")

    fixture = photo(ctx.folder)
    asset = upload(api, fixture)
    metadata(ctx, asset, fixture)
    second = photo(ctx.folder)
    other = upload(api, second)
    metadata(ctx, other, second)
    album = api.call("POST", "/albums", {"albumName": ctx.run, "assetIds": [asset]}, expect=201)
    initial = stream(reset=True)
    photos = {r["data"]["id"]: r["data"] for r in initial if r["type"] == "AssetV2"}
    check(asset in photos and other in photos and photos[asset]["checksum"] == fixture.checksum, "initial sync data")
    album_type = "AlbumV3" if v4 else "AlbumV2"
    check(any(r["type"] == album_type and r["data"]["id"] == album["id"] for r in initial), "album sync")
    acknowledge(initial)
    api.call("PUT", "/assets/" + asset, {"isFavorite": True})
    delta = stream()
    updates = [r["data"] for r in delta if r["type"] == "AssetV2" and r["data"]["id"] == asset]
    check(len(updates) == 1 and updates[0]["isFavorite"], "favorite update did not sync")
    acknowledge(delta)
    check(not any(r["type"] == "AssetV2" and r["ack"] in {d["ack"] for d in delta} for r in stream()), "sync replay")
    api.call("DELETE", "/sync/ack", {"types": ["AssetV2"]}, expect=204)
    check(not any(r["type"] == "AssetV2" for r in api.get("/sync/ack")), "checkpoint reset")
    check(any(r["type"] == "AssetV2" and r["data"]["id"] == asset for r in stream()), "asset backfill")
    return {"types": len(types), "initial_rows": len(initial), "delta_rows": len(delta)}


def performance(ctx):
    api = ctx.api
    fixtures = [photo(ctx.folder) for _ in range(ctx.workers)]

    def create(f):
        start = time.monotonic()
        asset = upload(api, f)
        return asset, time.monotonic() - start

    with ThreadPoolExecutor(max_workers=ctx.workers) as pool:
        start = time.monotonic()
        uploads = list(pool.map(create, fixtures))
        seconds = time.monotonic() - start
        assets = [a for a, _ in uploads]
        check(len(set(assets)) == ctx.workers, "concurrent upload IDs collided")
        for a, f in zip(assets, fixtures):
            metadata(ctx, a, f)

        def read(i):
            asset = assets[(i // 4) % len(assets)]
            start = time.monotonic()
            if i % 4 == 0:
                check(api.get("/assets/" + asset)["id"] == asset, "concurrent asset read")
            elif i % 4 == 1:
                check(search(api, id={"eq": asset}) == {asset}, "concurrent search")
            elif i % 4 == 2:
                check(
                    any(b["timeBucket"].startswith("2024-06") for b in api.get("/timeline/buckets")),
                    "timeline read",
                )
            else:
                _, headers, data = api.request("GET", f"/assets/{asset}/thumbnail")
                check(headers.get_content_type().startswith("image/") and len(data) > 256, "thumbnail read")
            return time.monotonic() - start

        start = time.monotonic()
        samples = list(pool.map(read, range(ctx.requests)))
        elapsed = time.monotonic() - start

        if ctx.workers > 1:
            body, headers = photo(ctx.folder).multipart()

            def race(_):
                return api.call("POST", "/assets", body, headers=headers, expect=(200, 201))

            results = list(pool.map(race, range(2)))
            check(
                len(ids(results)) == 1 and sorted(r["status"] for r in results) == ["created", "duplicate"],
                "concurrent duplicate uploads did not converge",
            )
    metrics = {
        "workers": ctx.workers,
        "requests": ctx.requests,
        "reads_per_s": round(len(samples) / elapsed, 2),
        "reads": summary(samples),
        "uploads": summary([t for _, t in uploads]),
        "uploads_per_s": round(len(uploads) / seconds, 2),
    }
    if ctx.p95_ms and metrics["reads"]["p95_ms"] > ctx.p95_ms:
        raise Failure(f"read latency exceeded {ctx.p95_ms} ms, measured {metrics['reads']['p95_ms']} ms at p95")
    return metrics


GROUPS = {
    "image": image,
    "gateway": gateway,
    "chunks": chunks,
    "resumable": resumable,
    "v4image": v4image,
    "video": movie,
    "large": lambda ctx: movie(ctx, True),
    "timeline": timeline,
    "library": library,
    "sharing": sharing,
    "permissions": permissions,
    "edits": edits,
    "events": events,
    "ml": ml,
    "ocr": ocr,
    "account": account,
    "sync": sync,
    "sync4": lambda ctx: sync(ctx, v4=True),
    "performance": performance,
}
