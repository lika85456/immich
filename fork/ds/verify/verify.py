import argparse
import json
import logging
import re
import secrets
import signal
import sys
import tempfile
import time
import traceback
from pathlib import Path

from checks import GROUPS
from client import Client, Failure, check, credentials, endpoint, eventually


def report(**data):
    print(json.dumps(data, separators=(",", ":")), flush=True)


def reason(error):
    if isinstance(error, Failure):
        return str(error)
    stack = traceback.extract_tb(error.__traceback__)
    frame = next((f for f in reversed(stack) if Path(f.filename).parent == Path(__file__).parent), stack[-1])
    return f"{type(error).__name__} at {Path(frame.filename).name} line {frame.lineno}"


def identity(run, role):
    return {"email": f"dsverify-{run}-{role}@example.invalid", "name": f"DS verify {run} {role}"}


def provision(ctx, role):
    details = identity(ctx.run, role)
    password = secrets.token_urlsafe(32)
    user = ctx.admin.call(
        "POST",
        "/admin/users",
        details | {"password": password, "notify": False, "shouldChangePassword": False, "isAdmin": False},
        expect=201,
    )
    check(user["email"] == details["email"] and not user["isAdmin"], "unexpected user creation response")
    client = ctx.public.login({"email": details["email"], "password": password})
    check(client.get("/users/me")["id"] == user["id"], "session identity mismatch")
    return client


def cleanup(ctx):
    targets = [identity(ctx.run, role) for role in ("owner", "peer")]
    users = ctx.admin.get("/admin/users", withDeleted="true")
    errors = []
    pending = set()
    for user in users:
        if user["email"] not in [t["email"] for t in targets]:
            continue
        try:
            check(
                {"email": user["email"], "name": user["name"]} in targets and user["isAdmin"] is False,
                "test identity mismatch, refused removal",
            )
            pending.add(user["id"])
            if user["status"] == "removing":
                continue
            result = ctx.admin.call("DELETE", "/admin/users/" + user["id"], {"force": True})
            check(result["id"] == user["id"] and result["status"] == "removing", "cleanup not acknowledged")
        except Exception as error:
            errors.append(reason(error))
    if pending and not errors:

        def removed():
            return pending.isdisjoint(u["id"] for u in ctx.admin.get("/admin/users", withDeleted="true"))

        eventually("test account deletion", removed, ctx.timeout)
    report(cleanup="failed" if errors else "complete", accounts=len(pending), errors=errors)
    return not errors


def execute(ctx):
    ctx.public = Client(endpoint(ctx.url), timeout=ctx.http_timeout)
    ctx.run = ctx.cleanup_run or secrets.token_hex(12)
    check(re.fullmatch("[0-9a-f]{24}", ctx.run), "invalid run ID")
    auth = credentials(ctx.credentials)
    check(ctx.public.get("/server/ping")["res"] == "pong", "server ping")
    ctx.admin = ctx.public.login(auth)
    failed = []
    cleanup_ok = True
    report(run=ctx.run)
    try:
        check(ctx.admin.get("/users/me")["isAdmin"], "administrator credentials required")
        if ctx.cleanup_run:
            return 0 if cleanup(ctx) else 1
        baseline = {q["name"]: q["statistics"]["failed"] for q in ctx.admin.get("/queues")}
        try:
            ctx.api = provision(ctx, "owner")
            if set(ctx.groups) & {"chunks", "sharing"}:
                ctx.peer = provision(ctx, "peer")
            for name in ctx.groups:
                report(group=name, status="started")
                start = time.monotonic()
                try:
                    with tempfile.TemporaryDirectory(dir=ctx.workdir, prefix="immich-verify-") as folder:
                        ctx.folder = Path(folder)
                        metrics = GROUPS[name](ctx)
                    report(
                        group=name,
                        status="pass",
                        seconds=round(time.monotonic() - start, 2),
                        metrics=metrics or {},
                    )
                except Exception as error:
                    failed.append(name)
                    report(
                        group=name, status="fail", seconds=round(time.monotonic() - start, 2), error=reason(error)
                    )
                finally:
                    for client in (ctx.api, getattr(ctx, "peer", None), ctx.public):
                        if client:
                            client.close()
            try:
                def idle():
                    queues = ctx.admin.get("/queues")
                    if any(q["statistics"]["active"] or q["statistics"]["waiting"] for q in queues):
                        return False
                    return queues

                queues = eventually("background jobs", idle, ctx.timeout)
                increased = [q["name"] for q in queues if q["statistics"]["failed"] > baseline.get(q["name"], 0)]
                check(not increased, "new failed jobs in " + ", ".join(increased))
                report(background="complete", queues=len(queues))
            except Exception as error:
                failed.append("background")
                report(background="fail", error=reason(error))
        finally:
            ctx.admin.close()
            cleanup_ok = cleanup(ctx)
    finally:
        ctx.admin.call("POST", "/auth/logout")
        ctx.admin.close()
        ctx.public.close()
    report(run=ctx.run, passed=len(ctx.groups) - len(set(ctx.groups) & set(failed)), failed=failed, cleanup_ok=cleanup_ok)
    return int(bool(failed) or not cleanup_ok)


def parse_args():
    parser = argparse.ArgumentParser(
        description="Verify an isolated Immich deployment. Creates disposable accounts."
    )
    parser.add_argument("--url", required=True, help="HTTPS server origin or /api URL")
    parser.add_argument(
        "--credentials", type=Path, required=True, help="private admin JSON file outside the repository"
    )
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--groups", nargs="+", choices=list(GROUPS), default=list(GROUPS))
    action.add_argument("--cleanup-run", help="retry cleanup of an interrupted run by its printed ID")
    parser.add_argument("--workdir", type=Path, default=Path("/var/tmp"))
    parser.add_argument("--timeout", type=int, default=180, help="seconds per background operation")
    parser.add_argument("--http-timeout", type=int, default=120, help="socket timeout in seconds")
    parser.add_argument("--workers", type=int, default=4, help="parallel uploads and readers (1-16)")
    parser.add_argument("--requests", type=int, default=40, help="mixed reads (4-2000)")
    parser.add_argument("--p95-ms", type=int, help="fail if mixed read p95 exceeds this limit")
    args = parser.parse_args()
    if not (1 <= args.workers <= 16 and 4 <= args.requests <= 2000 and args.timeout > 0 and args.http_timeout > 0):
        parser.error("invalid concurrency, request count or timeout")
    if len(args.groups) != len(set(args.groups)):
        parser.error("specify each group once")
    return args


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        sys.exit(execute(parse_args()))
    except (Exception, KeyboardInterrupt) as error:
        report(status="aborted", error=reason(error))
        sys.exit(1)
