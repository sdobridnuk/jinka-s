# SPDX-License-Identifier: MIT
"""Verify Jinka S source and release artifacts without executing their contents."""

import argparse
import gzip
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import struct
import subprocess
import sys
import tarfile
from urllib.parse import urlsplit
import zipfile


REGISTRY = "registry.npmjs.org"
APPROVED_LICENSES = {
    "0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BlueOak-1.0.0",
    "CC0-1.0", "ISC", "MIT", "PSF-2.0", "Unlicense", "Zlib",
}
MAX_FILE = 256 * 1024 * 1024
MAX_EXPANDED = 3 * 1024 * 1024 * 1024
MAX_FILES = 80_000
MAX_DEPTH = 6
SHA256 = re.compile(r"[a-f0-9]{64}\Z")
SEMVER = re.compile(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\Z")
PACKAGE = re.compile(r"(?:@[a-z\d][a-z\d._-]*/)?[a-z\d][a-z\d._-]*\Z")
URL = re.compile(r"https?://[^\s<>'`\x00\x22]+", re.I)
LICENSE_FILE = re.compile(r"(?:licen[cs]e|copying|notice|unlicense)(?:[._-].*)?$", re.I)
KNOWN_BINARY = {"exe", "dll", "node", "ico"}
# Licensed assets and reserved examples supplied by the exact locked npm
# dependencies. An edit, new file or different dependency still fails closed.
DEPENDENCY_FIXTURES = {
    "fast-uri/test/ipv6-canonical.test.js": ("647cca74400388c5ea503c67433507a71fa371ba3377e5ddcec5204948b16968", "ip"),
    "fast-uri/test/ipv6-validation.test.js": ("b34eae8daa2cd6717d6ff72098204692a393a0f4fbc6d47497557c42f28be79d", "ip"),
    "fast-uri/test/security.test.js": ("ce2138c92e7c0f6cbad4cdc8e6d142b66ecf78af192b04771cd3b48c604dbb1d", "dns"),
    "fast-uri/test/fixtures/uri-js-parse.json": ("c954f79d2fa7f4d9779a6e7514cdf8df1eeb95d0097ea62cd3b785d20f2d0859", "userinfo"),
    "neo-blessed/usr/linux": ("101b12a292fe10f3773a944215a1909d9c20a8bd9a45e8f4b6c0ff9c073955b2", "terminfo"),
    "neo-blessed/usr/windows-ansi": ("7be2f38fc817a51ebb2ea9cae9d1201c0ab56b697b3d44e789301f671d4426f2", "terminfo"),
    "neo-blessed/usr/xterm": ("b35a2bd27db9466dde96a3d292119c565bf866e1099bc604e06a9d022eb29b50", "terminfo"),
    "neo-blessed/usr/xterm-256color": ("86728869f93d78dfd5a1e37456f4b58720a8e283d91c336ec1643a2c90ee2acd", "terminfo"),
    "zod/src/v4/classic/tests/string.test.ts": ("04f902a3638ff3c33f78ee3dacba72a1a9e87034f00d8eded5f65acf2adc0f3a", "userinfo"),
}
DEPENDENCY_ROOT = re.compile(r"(?:^|/)node_modules/((?:@[^/]+/)?[^/]+)/([^/]+)\Z")
TEXT_SUFFIXES = {
    "ans", "bash", "bat", "c", "cjs", "cmd", "conf", "cs", "css", "csv", "cts", "fish",
    "gitattributes", "h", "htm", "html", "ini", "js", "json", "jsonl", "list", "log", "map",
    "md", "mjs", "mts", "npmignore", "patch", "ps1", "py", "rst", "service", "sh", "svg",
    "termcap", "terminfo", "toml", "ts", "txt", "xml", "yaml", "yml",
}
CREDENTIAL_PATTERNS = (
    re.compile(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----"),
    re.compile(r"(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{28,}|github_pat_[A-Za-z0-9_]{40,}|npm_[A-Za-z0-9]{36,})"),
    re.compile(r"(?<![A-Za-z0-9])(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}|(?:AKIA|ASIA)[0-9A-Z]{16})"),
    re.compile(r"\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*['\x22][^\s'\x22]{18,}['\x22]", re.I),
)


class AuditError(ValueError):
    """The input cannot be accepted for public redistribution."""


def fail(path, reason):
    # Never echo scanned values, secret candidates, or URL contents.
    raise AuditError(f"{path}: {reason}")


def clean_path(value):
    if not isinstance(value, str) or not value or any(char in value for char in "\\\x00:") or any(ord(char) < 32 for char in value):
        fail("<path>", "unsafe archive or source path")
    path = PurePosixPath(value)
    if str(path) != value or path.is_absolute() or any(
        word in {".", ".."} or word.endswith((".", " ")) for word in path.parts
    ):
        fail("<path>", "noncanonical archive or source path")
    for word in path.parts:
        if word.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL", *(
            name + str(i) for name in ("COM", "LPT") for i in range(1, 10)
        )}:
            fail("<path>", "Windows device name")
    return value


def json_bytes(data, path):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                fail(path, "duplicate JSON key")
            result[key] = value
        return result
    try:
        return json.loads(data, object_pairs_hook=unique)
    except (ValueError, UnicodeError):
        fail(path, "invalid JSON")


def expected_registry(value, path):
    try:
        url = urlsplit(value)
        valid = (
            url.scheme == "https" and url.netloc == REGISTRY and url.path.endswith(".tgz")
            and bool(url.path.split("/")[1]) and not url.query and not url.fragment
        )
    except (AttributeError, TypeError, ValueError):
        valid = False
    if not valid:
        fail(path, "dependency must resolve to a public npm tarball")


def license_verified(value):
    if not isinstance(value, str):
        return False
    terms = re.split(r"\s+(?:AND|OR)\s+", value.strip().strip("()"))
    return bool(terms) and all(term.strip("()") in APPROVED_LICENSES for term in terms)


def lock_dependencies(lock, path):
    """Return canonical lock records after checking transitive destinations and declared rights."""
    if not isinstance(lock, dict) or lock.get("lockfileVersion") != 3 or not isinstance(lock.get("packages"), dict):
        fail(path, "npm lockfile v3 required")
    root = lock["packages"].get("")
    if not isinstance(root, dict) or root.get("license") != "MIT":
        fail(path, "MIT root metadata missing")
    dependencies = []
    for key, package in sorted(lock["packages"].items()):
        if not key:
            continue
        if not isinstance(package, dict) or package.get("link") or not key.startswith("node_modules/"):
            fail(path, "linked or non-npm dependency")
        clean_path(key)
        name = package.get("name", key.rsplit("node_modules/", 1)[-1])
        version = package.get("version")
        if not isinstance(name, str) or not PACKAGE.fullmatch(name) or not isinstance(version, str) or not SEMVER.fullmatch(version):
            fail(path, "invalid locked package name or version")
        resolved = package.get("resolved")
        platforms = {"@sdobridnuk/jinka-s-linux-x64": "linux", "@sdobridnuk/jinka-s-win32-x64": "win32"}
        platform = platforms.get(name)
        local_platform = (
            resolved is None and platform and root.get("name") == "@sdobridnuk/jinka-s"
            and root.get("version") == version and root.get("optionalDependencies", {}).get(name) == version
            and package.get("optional") is True and package.get("os") == [platform] and package.get("cpu") == ["x64"]
        )
        if not local_platform:
            expected_registry(resolved, path)
        integrity = package.get("integrity")
        if not isinstance(integrity, str) or not re.fullmatch(r"sha(?:512-[A-Za-z0-9+/]{86}==|1-[A-Za-z0-9+/]{27}=)", integrity):
            fail(path, "missing dependency integrity")
        license_id = package.get("license")
        if not license_verified(license_id):
            fail(path, "unknown or unreviewed dependency license")
        dependencies.append({
            "path": key, "name": name, "version": version, "license": license_id,
            "resolved": resolved if not local_platform else f"https://{REGISTRY}/{name}",
            "integrity": integrity,
            "development": package.get("dev", False),
        })
    return dependencies


class Auditor:
    def __init__(self, *, private_markers=(), binaries=None):
        self.markers = tuple(marker.casefold() for marker in private_markers)
        self.binaries = binaries or {}
        self.file_count = 0
        self.expanded_bytes = 0
        self.installed_packages = set()
        self.dependency_notices = set()

    def charge(self, path, length):
        self.file_count += 1
        self.expanded_bytes += length
        if self.file_count > MAX_FILES or length > MAX_FILE or self.expanded_bytes > MAX_EXPANDED:
            fail(path, "audit resource limit exceeded")

    def text(self, path, value, *, binary=False, fixture=None):
        folded = value.casefold()
        if any(marker in folded for marker in self.markers):
            fail(path, "private organization, infrastructure or project marker")
        if any(pattern.search(value) for pattern in CREDENTIAL_PATTERNS):
            fail(path, "credential pattern")
        for match in URL.finditer(value):
            try:
                url = urlsplit(match.group().rstrip("),;]}"))
                host = url.hostname
            except ValueError:
                continue  # URI examples in dependency and runtime documentation can be templates.
            if not host:
                continue
            example_host = host in {"example.com", "example.net", "example.org", "localhost"} or host.endswith(
                (".example", ".invalid", ".test")
            )
            example_userinfo = example_host and url.username in {"user", "username", "alice"} and url.password in {
                "pass", "password", "example", "secret",
            }
            if url.username and url.password and not example_userinfo and fixture != "userinfo":
                fail(path, "URL contains credentials")
            if host.endswith((".internal", ".corp", ".intranet")) and fixture != "dns":
                fail(path, "private DNS name")
            if re.search(r"(?:[?&])(?:access_token|api_key|password|signature)=[^&\s]{12}", url.query and "?" + url.query):
                fail(path, "credential in URL query")
            try:
                endpoint = ipaddress.ip_address(host)
            except ValueError:
                continue
            private_subnet = endpoint.version == 4 and (
                host.startswith(("10.", "192.168.", "169.254."))
                or re.match(r"172\.(?:1[6-9]|2\d|3[01])\.", host)
            )
            ula = endpoint.version == 6 and host.casefold().startswith(("fc", "fd", "fe80:"))
            if (private_subnet or ula) and not binary and fixture != "ip":
                fail(path, "private IP endpoint")

    def filename(self, path):
        self.text("<path>", path)
        denied = {".git", ".npmrc", ".env", "credentials", "auth.json", "id_ed25519", "id_rsa"}
        for part in PurePosixPath(path).parts:
            if part.lower() in denied or re.search(r"\.(?:p12|pfx|pem|key|sqlite[\d]?|db)$", part, re.I):
                fail("<path>", "credential, history or state file")

    def payload(self, path, data, depth=0):
        self.charge(path, len(data))
        name = path.rsplit("!/", 1)[-1].rsplit("/", 1)[-1]
        lower = name.lower()
        if depth > MAX_DEPTH:
            fail(path, "nested archive limit exceeded")
        if data.startswith(b"PK\x03\x04") or lower.endswith(".zip"):
            self.zip(path, data, depth)
            return
        if data.startswith(b"\x1f\x8b") or lower.endswith((".tar", ".tgz", ".tar.gz")) or data[257:262] == b"ustar":
            self.tar(path, data, depth)
            return
        if lower.endswith((".tar.xz", ".tar.bz2", ".7z", ".rar")):
            fail(path, "unsupported archive format")
        suffix = lower.rsplit(".", 1)[-1] if "." in lower else ""
        fixture = None
        if "node_modules/" in path:
            relative_dependency = path.rsplit("node_modules/", 1)[-1]
            approved = DEPENDENCY_FIXTURES.get(relative_dependency)
            if approved and hashlib.sha256(data).hexdigest() == approved[0]:
                fixture = approved[1]
        if fixture == "terminfo":
            self.binary_strings(path, data)
            return
        binary = (
            suffix in KNOWN_BINARY or data.startswith((b"MZ", b"\x7fELF", b"\x00\x00\x01\x00"))
        )
        if binary:
            self.binary(path, data)
            return
        if suffix and suffix not in TEXT_SUFFIXES and not LICENSE_FILE.fullmatch(name):
            fail(path, "unsupported content type")
        try:
            decoded = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            fail(path, "invalid UTF-8 or unreviewed binary")
        if "\x00" in decoded:
            fail(path, "unreviewed binary")
        self.text(path, decoded, fixture=fixture)
        match = DEPENDENCY_ROOT.search(path)
        if match:
            package_root = path.rsplit("/", 1)[0]
            if LICENSE_FILE.fullmatch(name):
                self.dependency_notices.add(package_root)
            if name == "package.json":
                self.installed_packages.add(package_root)
        if name in {"package-lock.json", "npm-shrinkwrap.json"}:
            lock_dependencies(json_bytes(data, path), path)
        if name == "package.json":
            package = json_bytes(data, path)
            if not isinstance(package, dict):
                fail(path, "invalid package manifest")
            if "license" in package and not license_verified(package["license"]):
                fail(path, "unknown or unreviewed package license")
            publisher = package.get("publishConfig", {})
            if not isinstance(publisher, dict) or publisher.get("registry", f"https://{REGISTRY}/") not in {
                f"https://{REGISTRY}", f"https://{REGISTRY}/",
            } or publisher.get("access", "public") != "public":
                fail(path, "private package publication metadata")
            for field in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
                dependencies = package.get(field, {})
                if not isinstance(dependencies, dict) or any(
                    not isinstance(target, str)
                    or re.match(r"(?:\.|/|~[/\\]|[a-z][a-z+.-]*:)", target, re.I)
                    for target in dependencies.values()
                ):
                    fail(path, "package manifest references a non-registry dependency")

    def binary(self, path, data):
        # A reviewed manifest binds bytes as well as member names. Strings alone
        # cannot establish the provenance or licensing of an arbitrary executable.
        record = self.binaries.get(path)
        if not isinstance(record, dict) or record.get("sha256") != hashlib.sha256(data).hexdigest():
            fail(path, "missing or mismatched binary provenance")
        if not record.get("review") or not license_verified(record.get("license")):
            fail(path, "missing binary rights review")
        self.binary_strings(path, data)

    def binary_strings(self, path, data):
        for offset in range(0, len(data), 64 * 1024):
            chunk = data[offset:offset + 65 * 1024]
            self.text(path, chunk.decode("latin-1"), binary=True)
            for alignment in (0, 1):
                for encoding in ("utf-16-le", "utf-16-be"):
                    self.text(path, chunk[alignment:].decode(encoding, errors="ignore"), binary=True)

    def members(self, path, entries):
        names = set()
        for name, metadata, read in entries:
            clean_path(name)
            self.filename(name)
            if name.casefold() in names:
                fail(path, "duplicate case-insensitive archive member")
            names.add(name.casefold())
            self.text(path, metadata)
            if read is not None:
                yield f"{path}!/{name}", read

    def zip(self, path, data, depth):
        try:
            end = data.rfind(b"PK\x05\x06", max(0, len(data) - 65_557))
            if not data.startswith((b"PK\x03\x04", b"PK\x05\x06")) or end < 0 or end + 22 > len(data):
                fail(path, "invalid ZIP envelope")
            disk, central_disk, local_count, count, size, central, comment = struct.unpack_from("<4H2IH", data, end + 4)
            if disk or central_disk or local_count != count or end + 22 + comment != len(data) or central + size != end:
                fail(path, "multi-volume, extended or trailing ZIP content")
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if len(archive.infolist()) != count:
                    fail(path, "ZIP directory entry count mismatch")
                self.zip_layout(path, data, sorted(archive.infolist(), key=lambda item: item.header_offset), central)
                self.text(path, archive.comment.decode("latin-1"))
                def entries():
                    for member in archive.infolist():
                        mode = member.external_attr >> 16
                        kind = stat.S_IFMT(mode)
                        if kind not in {0, stat.S_IFDIR, stat.S_IFREG} or member.flag_bits & 1:
                            fail(path, "encrypted or nonregular ZIP member")
                        if member.file_size > MAX_FILE:
                            fail(path, "ZIP member exceeds file limit")
                        if member.filename != member.orig_filename:
                            fail(path, "malformed ZIP member name")
                        metadata = member.comment.decode("latin-1") + member.extra.decode("latin-1")
                        yield member.filename.rstrip("/"), metadata, None if member.is_dir() else (
                            lambda member=member: archive.read(member)
                        )
                for name, read in self.members(path, entries()):
                    self.payload(name, read(), depth + 1)
        except (OSError, RuntimeError, NotImplementedError, zipfile.BadZipFile):
            fail(path, "unreadable ZIP archive")

    def zip_layout(self, path, data, entries, central):
        offset = 0
        for member in entries:
            if member.header_offset != offset or offset + 30 > central or data[offset:offset + 4] != b"PK\x03\x04":
                fail(path, "unindexed ZIP content")
            name, extra = struct.unpack_from("<2H", data, offset + 26)
            header_end = offset + 30 + name + extra
            if header_end > central:
                fail(path, "invalid ZIP local header")
            self.text(path, data[offset + 30:header_end].decode("latin-1"))
            offset = header_end + member.compress_size
            if member.flag_bits & 8:
                if data[offset:offset + 4] == b"PK\x07\x08":
                    offset += 4
                if offset + 12 > central or struct.unpack_from("<3I", data, offset) != (
                    member.CRC, member.compress_size, member.file_size,
                ):
                    fail(path, "invalid ZIP data descriptor")
                offset += 12
        if offset != central:
            fail(path, "unindexed ZIP member or padding")

    def tar(self, path, data, depth):
        try:
            # Stream tar to avoid materializing a decompression bomb. tarfile
            # checks member headers and our separate expanded bytes budget.
            with tarfile.open(fileobj=io.BytesIO(data), mode="r|*") as archive:
                def entries():
                    for member in archive:
                        if not (member.isfile() or member.isdir()) or getattr(member, "sparse", None):
                            fail(path, "nonregular or sparse tar member")
                        if member.size > MAX_FILE:
                            fail(path, "tar member exceeds file limit")
                        metadata = json.dumps([
                            member.linkname, member.uname, member.gname, member.pax_headers,
                        ], ensure_ascii=False)
                        yield member.name.rstrip("/"), metadata, None if member.isdir() else (
                            lambda member=member: archive.extractfile(member).read(MAX_FILE + 1)
                        )
                for name, read in self.members(path, entries()):
                    self.payload(name, read(), depth + 1)
                self.text(path, json.dumps(archive.pax_headers, ensure_ascii=False))
            # Reject concealed data after the tar end marker instead of
            # relying on tarfile's early EOF. gzip also verifies CRC here.
            self.tar_trailer(path, data)
        except (tarfile.TarError, OSError, EOFError):
            fail(path, "unreadable tar archive")

    def tar_trailer(self, path, data):
        stream = gzip.GzipFile(fileobj=io.BytesIO(data)) if data.startswith(b"\x1f\x8b") else io.BytesIO(data)
        with stream:
            offset = 0
            zero = b"\x00" * 512
            while header := stream.read(512):
                if len(header) != 512:
                    fail(path, "partial tar block")
                offset += len(header)
                if header == zero:
                    if stream.read(512) != zero:
                        fail(path, "invalid tar end marker")
                    while trailer := stream.read(64 * 1024):
                        offset += len(trailer)
                        if trailer.strip(b"\x00") or offset > MAX_EXPANDED:
                            fail(path, "nonempty or oversized tar trailer")
                    return
                size = header[124:136]
                if size[0] & 0x80:
                    fail(path, "unsupported large tar extension")
                try:
                    skip = (int(size.strip(b" \x00") or b"0", 8) + 511) & ~511
                except ValueError:
                    fail(path, "invalid tar header size")
                if skip > MAX_FILE or offset + skip > MAX_EXPANDED:
                    fail(path, "oversized tar payload")
                while skip:
                    chunk = stream.read(min(skip, 64 * 1024))
                    if not chunk:
                        fail(path, "truncated tar payload")
                    if header[156:157] in {b"x", b"g", b"L", b"K"}:
                        self.text(path, chunk.decode("latin-1"))
                    skip -= len(chunk)
                    offset += len(chunk)
            fail(path, "tar end marker missing")

    def directory(self, root, *, reject_git=True):
        names = set()
        for folder, directories, files in os.walk(root, followlinks=False):
            for name in sorted(directories + files):
                disk = Path(folder, name)
                relative = disk.relative_to(root).as_posix()
                if relative == ".git" and not reject_git:
                    directories.remove(".git")
                    continue
                clean_path(relative)
                self.filename(relative)
                if relative.casefold() in names:
                    fail(relative, "duplicate case-insensitive source path")
                names.add(relative.casefold())
                info = disk.lstat()
                windows_link = getattr(info, "st_file_attributes", 0) & 0x400
                if windows_link or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                    fail(relative, "nonregular filesystem entry")
                if stat.S_ISREG(info.st_mode):
                    if info.st_size > MAX_FILE:
                        fail(relative, "file exceeds audit limit")
                    self.payload(relative, disk.read_bytes())

    def verify_dependency_notices(self):
        incomplete = self.installed_packages - self.dependency_notices
        if incomplete:
            fail(sorted(incomplete)[0], "installed dependency is missing its original license notice")


def history(root, auditor):
    """An export staging repository has one new root, exactly one branch and no other refs."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_REPLACE_OBJECTS="1")

    def git(*args, data=None):
        return subprocess.check_output(
            ["git", "-C", str(root), *args], input=data, env=env, stderr=subprocess.DEVNULL,
        ).strip()
    try:
        dotgit = root / ".git"
        if not dotgit.is_dir() or dotgit.is_symlink() or getattr(dotgit.lstat(), "st_file_attributes", 0) & 0x400:
            fail("<git>", "staging repository must be a regular directory")
        refs = git("for-each-ref", "--format=%(refname)").splitlines()
        if refs != [b"refs/heads/main"] or git("rev-list", "--all", "--count") != b"1":
            fail("<git>", "staging repository must contain exactly one clean main root commit")
        if (dotgit / "objects" / "info" / "alternates").exists():
            fail("<git>", "staging history uses external objects")
        if git("fsck", "--full", "--no-reflogs", "--unreachable"):
            fail("<git>", "staging repository contains unreferenced objects")
        auditor.text("<git>", git("cat-file", "commit", "HEAD").decode("utf-8"))
        manifest = source_manifest(root)
        expected = {row["path"]: row["mode"] for row in manifest["files"]}
        expected["jinka-source.json"] = "0644"
        paths = sorted(expected)
        working = git("hash-object", "--no-filters", "--stdin-paths",
                      data=("\n".join(paths) + "\n").encode()).decode().splitlines()
        if len(working) != len(paths):
            fail("<git>", "could not verify exported blob identities")
        object_id = dict(zip(paths, working))
        files = {}
        for entry in git("ls-tree", "-r", "-z", "HEAD").split(b"\x00"):
            if not entry:
                continue
            headers, raw_name = entry.split(b"\t", 1)
            mode, kind, oid = headers.decode("ascii").split(" ")
            relative = clean_path(raw_name.decode("utf-8"))
            if kind != "blob" or mode not in {"100644", "100755"}:
                fail("<git>", "staging commit includes a link or submodule")
            if oid != object_id.get(relative):
                fail(relative, "working-tree bytes differ from the staging commit")
            files[relative] = "0" + mode[-3:]
        if files != expected:
            fail("<git>", "staging commit differs from the exported allowlist")
    except (OSError, subprocess.SubprocessError):
        fail("<git>", "unable to verify staging history")


def source_manifest(root):
    path = root / "jinka-source.json"
    if not path.is_file():
        fail("jinka-source.json", "missing exported source manifest")
    manifest = json_bytes(path.read_bytes(), "jinka-source.json")
    rows = manifest.get("files")
    if manifest.get("schema") != 1 or not isinstance(rows, list) or not rows:
        fail("jinka-source.json", "invalid exported source manifest")
    expected = {}
    for row in rows:
        name = clean_path(row.get("path"))
        if name in expected or not SHA256.fullmatch(row.get("sha256", "")):
            fail("jinka-source.json", "invalid or repeated manifest entry")
        expected[name] = row["sha256"]
    actual = {}
    for current, directories, files in os.walk(root):
        if Path(current) == root and ".git" in directories:
            directories.remove(".git")
        for name in files:
            path = Path(current, name)
            key = path.relative_to(root).as_posix()
            if key != "jinka-source.json":
                actual[key] = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != expected:
        fail("jinka-source.json", "export differs from its source manifest")
    return manifest


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--kind", choices=("source", "artifacts"), required=True)
    parser.add_argument("--policy", type=Path)
    parser.add_argument("--binary-review", type=Path)
    parser.add_argument("--history", action="store_true")
    args = parser.parse_args(argv)
    policy = json_bytes(args.policy.read_bytes(), "<audit policy>") if args.policy else {}
    review = json_bytes(args.binary_review.read_bytes(), "<binary rights review>") if args.binary_review else {}
    if not isinstance(policy, dict) or not isinstance(review, dict):
        fail("<root>", "invalid audit settings")
    if not args.root.is_dir() or args.root.is_symlink() or args.history and args.kind != "source":
        fail("<root>", "the audit requires a real directory")
    auditor = Auditor(private_markers=policy.get("privateMarkers", ()), binaries=review)
    auditor.directory(args.root, reject_git=not args.history)
    auditor.verify_dependency_notices()
    if args.kind == "source":
        source_manifest(args.root)
    if args.history:
        history(args.root, auditor)
    if not auditor.file_count:
        fail("<root>", "audit contains no files")
    print(json.dumps({"result": "PASS", "kind": args.kind, "filesScanned": auditor.file_count}))


if __name__ == "__main__":
    try:
        main()
    except (AuditError, OSError):
        error = sys.exc_info()[1]
        print(str(error) if isinstance(error, AuditError) else "Unable to read audit input", file=sys.stderr)
        sys.exit(1)
