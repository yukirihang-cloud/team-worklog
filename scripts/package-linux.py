"""Build a Linux host archive from the build and verified Node.js distributions."""

import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import tarfile


ROOT = Path(__file__).resolve().parent.parent


def file_mode(member):
    if not (member.isfile() or member.isdir()):
        raise ValueError(f"发布包只支持普通文件和目录：{member.name}")
    member.uid = member.gid = 0
    member.uname = member.gname = "root"
    member.mode = 0o755 if member.isdir() else 0o644
    return member


def add_text(bundle, path, text, mode=0o644):
    body = text.encode("utf-8")
    entry = tarfile.TarInfo(path)
    entry.mode = mode
    entry.size = len(body)
    bundle.addfile(entry, BytesIO(body))


def add_directory(bundle, path):
    entry = tarfile.TarInfo(path)
    entry.type = tarfile.DIRTYPE
    bundle.addfile(file_mode(entry))


def node_version(archive, arch, sums):
    match = re.fullmatch(rf"node-(v24\.\d+\.\d+)-linux-{arch}\.tar\.xz", archive.name)
    if not match:
        raise ValueError(f"需要 Node.js 24 Linux {arch} 官方归档：{archive.name}")
    with archive.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    if digest != sums.get(archive.name):
        raise ValueError(f"Node.js 归档校验失败：{archive.name}")
    return match[1]


def add_runtime(bundle, prefix, archive, version, arch):
    with tarfile.open(archive, "r:xz") as source:
        distribution = f"node-{version}-linux-{arch}"
        files = [(f"{distribution}/bin/node", f"{prefix}/runtime/{arch}/node", 0o755)]
        if arch == "x64":
            files.append((f"{distribution}/LICENSE", f"{prefix}/Node.js-LICENSE.txt", 0o644))
        for original, name, mode in files:
            member = source.getmember(original)
            with source.extractfile(member) as body:
                entry = file_mode(tarfile.TarInfo(name))
                entry.size = member.size
                entry.mode = mode
                bundle.addfile(entry, body)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checksums", type=Path, help="来自 nodejs.org 的 SHASUMS256.txt")
    parser.add_argument("x64", type=Path)
    parser.add_argument("arm64", type=Path)
    args = parser.parse_args()
    sums = {name: digest for digest, name in (line.split() for line in args.checksums.read_text().splitlines())}
    node = node_version(args.x64, "x64", sums)
    if node != node_version(args.arm64, "arm64", sums):
        raise ValueError("两个架构的 Node.js 版本必须一致。")
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    required = ("dist/index.html", "dist/worklog-worker.js", "dist-server/index.cjs", "dist-server/webp_node_dec.wasm")
    if any(not (ROOT / path).is_file() for path in required):
        raise FileNotFoundError("请先运行 npm run build。")
    prefix = f"TeamWorklog-Host-Linux-{version}"
    folder = ROOT / "release"
    folder.mkdir(exist_ok=True)
    archive = folder / f"TeamWorklog-Host-{version}-linux.tar.gz"
    temporary = archive.with_suffix(".tmp")
    try:
        with tarfile.open(temporary, "w:gz", compresslevel=4) as bundle:
            for directory in ("", "/runtime", "/runtime/x64", "/runtime/arm64"):
                add_directory(bundle, prefix + directory)
            for directory in ("dist", "dist-server"):
                bundle.add(ROOT / directory, arcname=f"{prefix}/{directory}", filter=file_mode)
            add_text(bundle, f"{prefix}/manifest.json", json.dumps({"app": "team-worklog", "version": version}) + "\n")
            add_text(bundle, f"{prefix}/README.md", (ROOT / "README.md").read_text(encoding="utf-8"))
            for file in ("start-host.sh", "check-host.cjs", "manage-leader.cjs", "credentials.cjs"):
                add_text(bundle, f"{prefix}/{file}", (ROOT / "scripts" / file).read_text(encoding="utf-8"),
                         0o755 if file.endswith(".sh") else 0o644)
            add_runtime(bundle, prefix, args.x64, node, "x64")
            add_runtime(bundle, prefix, args.arm64, node, "arm64")
        temporary.replace(archive)
    finally:
        temporary.unlink(missing_ok=True)
    print(archive)


if __name__ == "__main__":
    main()
