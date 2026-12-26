import hashlib
import io
import json
import secrets
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import checks
import verify
from client import Client, Failure, credentials, endpoint
from media import GPS, MIB, Fixture, inspect, photo, run, video
from uploads import chunked, verify_original


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send(self, status, data, **headers):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/api/redirect":
            return self.send(302, self.server.secret.encode(), Location="/api/unused")
        data = self.server.parts["main"]
        if "Range" in self.headers:
            first, last = map(int, self.headers["Range"][6:].split("-"))
            return self.send(
                206, bytes(data[first : last + 1]), **{"Content-Range": f"bytes {first}-{last}/{len(data)}"}
            )
        self.send(200, bytes(data))

    def do_PUT(self):
        data = self.rfile.read(int(self.headers["Content-Length"]))
        offset = int(self.headers["Upload-Offset"])
        part = self.server.parts["sidecar" if self.path.endswith("/sidecar") else "main"]
        if offset + len(data) > int(self.headers["Upload-Length"]):
            return self.send(400, {})
        if offset != len(part):
            return self.send(409, {"size": len(part)})
        part.extend(data)
        self.send(200, {"size": len(part) + int(self.server.wrong_offset)})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        for name in ("main", "sidecar"):
            if name == "sidecar" and name not in body:
                continue
            meta = body if name == "main" else body[name]
            part = self.server.parts[name]
            if len(part) != meta["size"]:
                return self.send(409, {"size": len(part)})
            if hashlib.sha1(part).hexdigest() != meta["checksum"]:
                part.clear()
                return self.send(400, {})
        self.server.finishes += 1
        if self.server.finishes == 1:
            return self.send(202, {"status": "processing"})
        self.send(201, {"status": "created", "id": "test"})


class Offline(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/var/tmp")
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        server.parts = {"main": bytearray(), "sidecar": bytearray()}
        server.wrong_offset = False
        server.finishes = 0
        server.secret = secrets.token_hex()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        client = Client(endpoint(f"http://127.0.0.1:{server.server_port}"), {"Authorization": server.secret})
        self.addCleanup(client.close)
        return client, server

    def test_media(self):
        f = photo(self.folder)
        self.assertNotEqual(f.digest, photo(self.folder).digest)
        self.assertEqual(inspect(f.path)["width"], 1280)
        tags = json.loads(run("exiftool", "-j", "-n", f.path))[0]
        self.assertEqual(tags["Make"], "DSVerify")
        self.assertAlmostEqual(tags["GPSLatitude"], GPS[0])
        self.assertAlmostEqual(tags["GPSLongitude"], GPS[1])
        self.assertEqual(tags["DateTimeOriginal"], "2024:06:15 12:34:56")
        self.assertEqual(inspect(photo(self.folder, text=True).path)["height"], 800)
        for large in (False, True):
            clip = video(self.folder, large)
            self.assertEqual(clip.size > 100 * MIB, large)
            self.assertEqual(inspect(clip.path)["codec_name"], "mjpeg")

    def test_resume_and_download(self):
        client, server = self.server()
        path = self.folder / "test.jpg"
        path.write_bytes(secrets.token_bytes(16389))
        f = Fixture(path)
        asset, metrics = chunked(client, f, 5, sidecar=True)
        self.assertEqual(server.finishes, 3)
        self.assertEqual(metrics["bytes"], f.size)
        verify_original(client, asset, f)
        server.parts["main"][0] ^= 1
        with self.assertRaisesRegex(Failure, "SHA-256"):
            verify_original(client, asset, f)

    def test_wrong_offset_and_redirect(self):
        client, server = self.server()
        path = self.folder / "test.jpg"
        path.write_bytes(secrets.token_bytes(8192))
        server.wrong_offset = True
        with self.assertRaisesRegex(Failure, "incorrect chunk offset"):
            chunked(client, Fixture(path), 5)
        with self.assertRaisesRegex(Failure, "302") as failure:
            client.get("/redirect")
        self.assertNotIn(server.secret, verify.reason(failure.exception))

    def test_credentials(self):
        path = self.folder / "auth.json"
        value = {"email": "test@example.invalid", "password": secrets.token_hex()}
        path.write_text(json.dumps(value))
        path.chmod(0o644)
        with self.assertRaises(Failure):
            credentials(path)
        path.chmod(0o600)
        self.assertEqual(credentials(path), value)
        for url in ("http://example.invalid", "https://name@example.invalid", "https://example.invalid/?key=abc"):
            with self.assertRaises(Failure):
                endpoint(url)

    def test_cleanup_scope(self):
        admin = Mock()
        ctx = SimpleNamespace(run=secrets.token_hex(12), admin=admin)
        owner = verify.identity(ctx.run, "owner") | {"status": "active", "isAdmin": False, "id": "created"}
        admin.get.return_value = [
            owner,
            owner | {"id": "other", "email": "other@example.invalid"},
            owner | verify.identity(ctx.run, "peer") | {"id": "protected", "isAdmin": True},
        ]
        admin.call.return_value = {"id": "created", "status": "removing"}
        with redirect_stdout(io.StringIO()):
            self.assertFalse(verify.cleanup(ctx))
        admin.call.assert_called_once_with("DELETE", "/admin/users/created", {"force": True})

    def test_interrupt_cleanup(self):
        ctx = SimpleNamespace(
            url="https://example.invalid",
            http_timeout=5,
            cleanup_run=None,
            credentials=None,
            groups=["image"],
            workdir=self.folder,
        )
        with (
            patch.object(verify, "Client") as factory,
            patch.object(verify, "credentials"),
            patch.object(verify, "provision", side_effect=KeyboardInterrupt),
            patch.object(verify, "cleanup") as cleanup,
            redirect_stdout(io.StringIO()),
        ):
            factory.return_value.get.return_value = {"res": "pong"}
            with self.assertRaises(KeyboardInterrupt):
                verify.execute(ctx)
            cleanup.assert_called_once_with(ctx)

    def test_cleanup_waits_and_scopes_by_run(self):
        admin = Mock()
        ctx = SimpleNamespace(run=secrets.token_hex(12), admin=admin, timeout=3)
        owner = verify.identity(ctx.run, "owner") | {"status": "active", "isAdmin": False, "id": "owner"}
        peer = verify.identity(ctx.run, "peer") | {"status": "removing", "isAdmin": False, "id": "peer"}
        other = owner | verify.identity(secrets.token_hex(12), "owner") | {"id": "other"}
        admin.get.side_effect = [[owner, peer, other], [peer, other], [other]]
        admin.call.return_value = {"id": "owner", "status": "removing"}
        with redirect_stdout(io.StringIO()):
            self.assertTrue(verify.cleanup(ctx))
        admin.call.assert_called_once_with("DELETE", "/admin/users/owner", {"force": True})
        self.assertEqual(admin.get.call_count, 3)

    def test_group_failure_is_redacted_and_run_continues(self):
        ctx = SimpleNamespace(
            url="https://example.invalid",
            http_timeout=5,
            cleanup_run=None,
            credentials=None,
            groups=["image", "video"],
            timeout=3,
            workdir=self.folder,
        )
        secret = secrets.token_hex()
        output = io.StringIO()
        groups = {"image": Mock(side_effect=RuntimeError(secret)), "video": Mock(return_value={})}
        with (
            patch.object(verify, "Client") as factory,
            patch.object(verify, "credentials"),
            patch.object(verify, "provision"),
            patch.dict(verify.GROUPS, groups),
            patch.object(verify, "cleanup", return_value=True),
            redirect_stdout(output),
        ):
            factory.return_value.get.return_value = {"res": "pong"}
            self.assertEqual(verify.execute(ctx), 1)
        self.assertNotIn(secret, output.getvalue())
        self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["failed"], ["image"])
        groups["video"].assert_called_once()

    def test_events(self):
        from websockets.sync.server import serve

        def handler(ws):
            ws.send('0{"sid":"test"}')
            if ws.recv() != "40":
                return
            ws.send("2")
            if ws.recv() != "3":
                return
            ws.send('42["on_server_version",{}]')
            ws.send('42["on_upload_success",{"id":"other"}]')
            ws.send('42["on_upload_success",{"id":"asset"}]')
            ws.send('42["on_asset_trash",["asset"]]')
            ws.send('42["on_asset_restore",["asset"]]')

        with serve(handler, "127.0.0.1", 0) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            api = Mock(headers={}, server=endpoint(f"http://127.0.0.1:{server.socket.getsockname()[1]}"))
            with patch.object(checks, "photo"), patch.object(checks, "upload", return_value="asset"):
                checks.events(SimpleNamespace(api=api, folder=self.folder, timeout=5))
            self.assertEqual(api.call.call_count, 2)


if __name__ == "__main__":
    unittest.main()
