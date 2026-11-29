#!/usr/bin/env python3
"""Verify an age-decrypted backup before writing any of its payload."""
import argparse
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import sys


PORTAL = {"env", "amnezia.json", "portal.sqlite", "README.txt"}
META = {"manifest.json", "manifest.sig"}
MAX_PAYLOAD = 256 * 1024 * 1024
ED25519_SPKI = bytes.fromhex("302a300506032b6570032100")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def regular(member):
    return member.type in (tarfile.REGTYPE, tarfile.AREGTYPE)


def members(archive, limit, accept):
    found = {}
    size = 0
    for member in archive:
        name = member.name.removeprefix("./")
        require(name not in found and len(found) < limit and accept(name, member),
                "в архиве есть неожиданный путь, повтор имени или небезопасный тип записи")
        size += member.size
        require(0 <= member.size and size <= MAX_PAYLOAD, "превышен размер файлов в архиве")
        found[name] = member
    return found


def read_member(archive, member, limit):
    require(member.size <= limit, "слишком большой манифест")
    return archive.extractfile(member).read()


def public_key(path):
    if path is None:
        return None
    text = path.read_text(encoding="ascii").strip()
    key = base64.b64decode(text, validate=True)
    require(base64.b64encode(key).decode() == text and len(key) == 44 and key.startswith(ED25519_SPKI),
            "нужен доверенный открытый ключ Ed25519 в формате SPKI DER base64")
    return key


def verify_signature(manifest, signature, key, temp):
    require(key is not None, "для подписанного архива укажите доверенный открытый ключ")
    require(len(signature) == 64, "неверный размер подписи манифеста")
    for name, data in {"manifest": manifest, "signature": signature, "public": key}.items():
        (temp / name).write_bytes(data)
    result = subprocess.run([
        "openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER",
        "-inkey", str(temp / "public"), "-in", str(temp / "manifest"), "-sigfile", str(temp / "signature")
    ], capture_output=True, check=False)
    require(result.returncode == 0, "подпись манифеста не прошла проверку")


def verify_envelope(archive, allowed, required, kind, key, allow_unsigned, temp):
    entries = members(archive, len(allowed | META), lambda name, entry: name in allowed | META and regular(entry))
    require(required <= entries.keys(), "в архиве отсутствуют обязательные файлы")
    if not META.intersection(entries):
        require(allow_unsigned, "архив без подписи допускается только при явном ручном восстановлении")
        return entries, None
    require(META <= entries.keys(), "неполный комплект подписи")
    raw = read_member(archive, entries["manifest.json"], 16_384)
    signature = read_member(archive, entries["manifest.sig"], 64)
    verify_signature(raw, signature, key, temp)
    manifest = json.loads(raw)
    require(isinstance(manifest, dict) and manifest.get("version") == 1 and manifest.get("kind") == kind,
            "неизвестный формат манифеста")
    require(isinstance(manifest.get("portalHost"), str)
            and re.fullmatch(r"[a-z0-9.-]{1,253}", manifest["portalHost"]), "некорректное имя портала")
    created_at = manifest.get("createdAt", "")
    require(isinstance(created_at, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", created_at),
            "неверное время создания бэкапа")
    require(datetime.fromisoformat(created_at.replace("Z", "+00:00")) <= datetime.now(timezone.utc) + timedelta(minutes=5),
            "время создания бэкапа из будущего")
    bundle = manifest.get("bundle")
    require(bundle is None or isinstance(bundle, str) and re.fullmatch(r"[0-9a-f]{32}", bundle), "неверный комплект бэкапа")
    hashes = manifest.get("files")
    require(isinstance(hashes, dict) and hashes.keys() == entries.keys() - META, "состав архива не совпадает с манифестом")
    for name, expected in hashes.items():
        with archive.extractfile(entries[name]) as payload:
            actual = hashlib.sha256()
            for chunk in iter(lambda: payload.read(1024 * 1024), b""):
                actual.update(chunk)
        require(actual.hexdigest() == expected, "контрольная сумма файла не совпадает с манифестом")
    return entries, manifest


def write_member(archive, member, target):
    with archive.extractfile(member) as source, target.open("xb") as output:
        shutil.copyfileobj(source, output)


def portal_files(args, key, temp):
    with tarfile.open(args.backup, "r:gz") as archive:
        entries, manifest = verify_envelope(archive, PORTAL, PORTAL - {"README.txt"}, "portal", key,
                                            args.allow_unsigned, temp)
        for name in PORTAL.intersection(entries):
            write_member(archive, entries[name], args.out / name)
    if manifest:
        names = re.findall(r"^PORTAL_HOST=(.*)$", (args.out / "env").read_text(encoding="utf-8"), re.MULTILINE)
        require(names == [manifest["portalHost"]], "имя портала в настройках не совпадает с манифестом")
    return manifest


def validate_snapshot(folder):
    backup = json.loads((folder / "amnezia.json").read_bytes())
    part = backup["amneziaWg3"]
    peers = set(re.findall(r"^\s*PublicKey\s*=\s*(\S+)\s*$", part["wgConfig"], re.MULTILINE))
    clients = {client["clientId"] for client in part["clients"]}
    path = (folder / "portal.sqlite").resolve().as_uri()
    with sqlite3.connect(path + "?mode=ro&immutable=1", uri=True) as db:
        require(db.execute("PRAGMA quick_check").fetchone() == ("ok",), "копия SQLite повреждена")
        for peer, revoked in db.execute("SELECT client_id, revoked_at FROM devices WHERE protocol = 'amneziawg3'"):
            require(peer not in peers if revoked else peer in peers and peer in clients,
                    "SQLite и набор ключей AmneziaWG не совпадают")


def caddy_path(name, entry):
    if name in ("", "."):
        return entry.isdir()
    parts = name.rstrip("/").split("/")
    return (parts[0] == "caddy" and all(re.fullmatch(r"[A-Za-z0-9_.@+-]+", part)
            and part not in (".", "..") for part in parts)
            and (entry.isdir() or len(parts) > 1 and regular(entry)))


def copy_caddy(path, out):
    with tarfile.open(path, "r:gz") as archive:
        entries = members(archive, 4096, caddy_path)
        out.mkdir()
        for name, entry in entries.items():
            if name in ("", "."):
                continue
            target = out / name
            if entry.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                write_member(archive, entry, target)


def caddy_files(args, portal, key, temp):
    if not portal:
        copy_caddy(args.caddy, args.out / "caddy-files")
        return
    with tarfile.open(args.caddy, "r:gz") as archive:
        entries, caddy = verify_envelope(archive, {"caddy.tar.gz"}, {"caddy.tar.gz"}, "caddy", key, False, temp)
        require(portal["bundle"] and caddy["bundle"] == portal["bundle"] and caddy["portalHost"] == portal["portalHost"],
                "архив Caddy относится к другому комплекту")
        inner = temp / "caddy.tar.gz"
        write_member(archive, entries["caddy.tar.gz"], inner)
    copy_caddy(inner, args.out / "caddy-files")


def main():
    parser = argparse.ArgumentParser()
    for name in ("backup", "caddy", "public-key", "out"):
        parser.add_argument("--" + name, type=Path, required=name in ("backup", "out"))
    parser.add_argument("--allow-unsigned", action="store_true")
    parser.add_argument("--signing-key", type=Path)
    args = parser.parse_args()
    key = public_key(args.public_key)
    with tempfile.TemporaryDirectory(dir=args.out) as work:
        temp = Path(work)
        manifest = portal_files(args, key, temp)
        validate_snapshot(args.out)
        if args.caddy:
            caddy_files(args, manifest, key, temp)
        if args.signing_key:
            text = args.signing_key.read_text(encoding="ascii").strip()
            secret = base64.b64decode(text, validate=True)
            require(base64.b64encode(secret).decode() == text
                    and len(secret) == 48 and secret.startswith(bytes.fromhex("302e020100300506032b657004220420")),
                    "некорректный закрытый ключ подписи")
            result = subprocess.run(["openssl", "pkey", "-inform", "DER", "-pubout", "-outform", "DER"],
                                    input=secret, capture_output=True, check=False)
            require(result.returncode == 0 and result.stdout == key, "закрытый ключ не соответствует доверенному ключу подписи")
            (args.out / "signing-key").write_text(text, encoding="ascii")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError, sqlite3.Error) as error:
        message = str(error) if type(error) is ValueError else "формат архива или базы данных повреждён"
        print(f"Проверка бэкапа: {message}", file=sys.stderr)
        sys.exit(1)
