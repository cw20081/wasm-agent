#!/usr/bin/env python3
"""Loopback upload companion for an unmodified goose serve behind HTTPS."""
import argparse
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import re
from urllib.parse import parse_qs, urlsplit

LIMIT = 16 * 1024 * 1024
CORS_HEADERS = "Content-Type, X-Secret-Key"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def allowed(relative, project_assets):
    parts = relative.split("/")
    if len(relative.encode()) > 500 or any(
        part in ("", ".", "..") or "\\" in part or len(part.encode()) > 255
        or any(ord(c) < 32 or ord(c) == 127 for c in part) for part in parts
    ):
        return False
    if parts[0] == "uploads" and len(parts) > 1:
        return True
    if not project_assets:
        return False
    if parts in (["AGENTS.md"], [".goosehints"]):
        return True
    if len(parts) == 3 and parts[:2] == [".goose", "recipes"]:
        return parts[2].endswith((".yaml", ".yml", ".json"))
    return (
        len(parts) == 4 and parts[:2] == [".agents", "skills"]
        and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", parts[2]) is not None
        and parts[3] == "SKILL.md"
    )


def create(root_fd, path, data):
    """Resolve each parent without following links and publish a complete new file."""
    parts = path.split("/")
    fd = os.dup(root_fd)
    try:
        for part in parts[:-1]:
            try:
                os.mkdir(part, mode=0o750, dir_fd=fd)
            except FileExistsError:
                pass
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        staging = ".upload-" + os.urandom(16).hex()
        storage = os.open(staging, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640, dir_fd=fd)
        try:
            with os.fdopen(storage, "wb") as output:
                output.write(data)
            os.link(staging, parts[-1], src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        finally:
            os.unlink(staging, dir_fd=fd)
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--origin", action="append", required=True)
    parser.add_argument("--port", type=int, default=3285)
    parser.add_argument("--route", default="/workspace-files")
    parser.add_argument("--project-assets", action="store_true")
    args = parser.parse_args()
    secret = os.environ.get("GOOSE_SERVER__SECRET_KEY", "")
    if not secret:
        parser.error("GOOSE_SERVER__SECRET_KEY is required")
    root = args.workspace.resolve(strict=True)
    fd = os.open(root, DIRECTORY)

    class Upload(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(15)

        def log_message(self, *_):
            # Filenames and request paths may be private.
            pass

        def reply(self, status, body=None):
            data = json.dumps(body).encode() if body is not None else b""
            self.send_response(status)
            if self.headers.get("Origin") in args.origin:
                self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", CORS_HEADERS)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self):
            permitted = self.headers.get("Origin") in args.origin and urlsplit(self.path).path == args.route
            self.reply(204 if permitted else 403)

        def do_POST(self):
            if self.headers.get("Origin") not in args.origin or not hmac.compare_digest(
                self.headers.get("X-Secret-Key", "").encode(), secret.encode()
            ):
                self.reply(403)
                return
            url = urlsplit(self.path)
            try:
                query = parse_qs(url.query, strict_parsing=True, max_num_fields=2)
                cwd, = query["cwd"]
                relative, = query["path"]
                size = int(self.headers.get("Content-Length", ""))
            except (KeyError, ValueError):
                self.reply(400)
                return
            if (url.path != args.route or cwd != str(root)
                or not allowed(relative, args.project_assets) or not 0 <= size <= LIMIT):
                self.reply(403)
                return
            data = self.rfile.read(size)
            if len(data) != size:
                self.reply(400)
                return
            if not relative.startswith("uploads/"):
                try:
                    if size > 128 * 1024:
                        raise ValueError()
                    data.decode("utf-8")
                except ValueError:
                    self.reply(400)
                    return
            try:
                create(fd, relative, data)
            except FileExistsError:
                self.reply(409)
            except OSError:
                self.reply(422)
            else:
                self.reply(201, {"path": str(root / relative)})

    try:
        with HTTPServer(("127.0.0.1", args.port), Upload) as server:
            server.serve_forever()
    finally:
        os.close(fd)


if __name__ == "__main__":
    main()
