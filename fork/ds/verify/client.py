import http.client
import json
import math
import os
import re
import shutil
import stat
import threading
import time
from urllib.parse import urlencode, urlsplit


class Failure(Exception):
    pass


def check(condition, message):
    if not condition:
        raise Failure(message)


def credentials(path):
    resolved = path.resolve(strict=True)
    check(not any((p / ".git").exists() for p in resolved.parents), "credentials must be outside checkout")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as source:
        info = os.fstat(source.fileno())
        check(
            stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "credentials must be a private regular file owned by the current user (chmod 600)",
        )
        data = json.loads(source.read(16384))
    check(
        isinstance(data, dict)
        and set(data) == {"email", "password"}
        and all(isinstance(v, str) and v for v in data.values()),
        "invalid credentials file",
    )
    return data


def endpoint(url):
    parsed = urlsplit(url)
    check(
        parsed.scheme == "https"
        or (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}),
        "use HTTPS or a loopback URL",
    )
    check(
        parsed.hostname
        and parsed.username is None
        and not parsed.query
        and not parsed.fragment
        and parsed.path.rstrip("/") in {"", "/api"},
        "expected server origin or /api URL without credentials",
    )
    return parsed


def summary(samples):
    ordered = sorted(samples)
    return {f"p{p}_ms": round(ordered[math.ceil(len(ordered) * p / 100) - 1] * 1000, 1) for p in (50, 95, 99)}


class Client:
    def __init__(self, server, headers=None, timeout=120):
        self.server = server
        self.headers = headers or {}
        self.timeout = timeout
        self.local = threading.local()

    def login(self, data):
        login = self.call("POST", "/auth/login", data, expect=201)
        return Client(self.server, {"Authorization": "Bearer " + login["accessToken"]}, self.timeout)

    def close(self):
        if connection := getattr(self.local, "connection", None):
            connection.close()
            self.local.connection = None

    def request(self, method, path, body=None, *, expect=200, headers=None, query=None, dest=None):
        target = "/api" + path
        if query:
            target += "?" + urlencode(query)
        headers = self.headers | (headers or {})
        if isinstance(body, dict):
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        connection = getattr(self.local, "connection", None)
        if connection and time.monotonic() - self.local.last_used > 3:
            self.close()
            connection = None
        if not connection:
            factory = http.client.HTTPSConnection if self.server.scheme == "https" else http.client.HTTPConnection
            connection = self.local.connection = factory(
                self.server.hostname, self.server.port, timeout=self.timeout
            )
        route = re.sub(r"[a-f0-9-]{32,}", "{id}", path)
        label = method + " " + (route if re.fullmatch(r"[/a-z{}-]+", route) else "/{resource}")
        try:
            connection.request(method, target, body, headers)
            with connection.getresponse() as response:
                statuses = (expect,) if isinstance(expect, int) else expect
                check(response.status in statuses, f"{label} returned HTTP {response.status}, expected {statuses}")
                if dest and response.status < 300:
                    with dest.open("wb") as file:
                        shutil.copyfileobj(response, file, 256 * 1024)
                    data = None
                else:
                    data = response.read()
                self.local.last_used = time.monotonic()
                return response.status, response.headers, data
        except (OSError, http.client.HTTPException) as exc:
            self.close()
            raise Failure(f"{label} failed ({type(exc).__name__})") from None
        except BaseException:
            self.close()
            raise

    def call(self, method, path, body=None, **options):
        status, _, data = self.request(method, path, body, **options)
        if data and status < 300:
            return json.loads(data)

    def get(self, path, **query):
        return self.call("GET", path, query=query)


def eventually(label, probe, timeout):
    start = time.monotonic()
    delay = 0.4
    while True:
        result = probe()
        if result:
            return result
        elapsed = time.monotonic() - start
        check(elapsed < timeout, f"timed out waiting for {label} after {elapsed:.1f}s")
        time.sleep(min(delay, timeout - elapsed))
        delay = min(delay * 1.5, 4)
