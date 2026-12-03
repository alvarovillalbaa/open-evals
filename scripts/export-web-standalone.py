"""Export an Open Evals standalone Next.js build and its web assets."""

import argparse
import json
import os
from collections.abc import Iterator
from gzip import GzipFile
from hashlib import file_digest
from pathlib import Path, PurePosixPath
from posixpath import normpath
from stat import S_IMODE, S_ISDIR, S_ISLNK, S_ISREG
from tarfile import DIRTYPE, SYMTYPE, TarFile, TarInfo
from tarfile import open as tar_open
from tempfile import NamedTemporaryFile

APP = PurePosixPath("apps/web")
ENTRY_POINT = APP / "server.js"


def directory(path: Path) -> Path:
    if path.is_symlink() or not path.is_dir():
        raise ValueError(f"Expected a build directory at {path}")
    return path.resolve(strict=True)


def entries(
    root: Path, prefix: PurePosixPath
) -> Iterator[tuple[Path, PurePosixPath, os.stat_result]]:
    for path in sorted(root.iterdir()):
        name = prefix / path.name
        info = path.lstat()
        yield path, name, info
        if S_ISDIR(info.st_mode):
            yield from entries(path, name)


def append_file(
    archive: TarFile,
    root: Path,
    prefix: PurePosixPath,
    path: Path,
    name: PurePosixPath,
    info: os.stat_result,
) -> None:
    if path.name in {".env", ".npmrc"} or path.name.startswith(".env."):
        raise ValueError(f"Runtime configuration cannot be exported: {name}")
    member = TarInfo(name.as_posix())
    mode = info.st_mode
    member.mode = 0o644 | (S_IMODE(mode) & 0o111)
    if S_ISDIR(mode):
        member.type = DIRTYPE
        member.mode = 0o755
    elif S_ISLNK(mode):
        target = os.readlink(path)
        relative = PurePosixPath(normpath((name.parent / target).as_posix()))
        if (
            relative.is_absolute()
            or relative.parts[:1] == ("..",)
            or not relative.is_relative_to(prefix)
            or not path.resolve(strict=True).is_relative_to(root)
        ):
            raise ValueError(f"Build symlink leaves its exported directory: {name}")
        member.type = SYMTYPE
        member.linkname = target
        member.mode = 0o777
    elif S_ISREG(mode):
        member.size = info.st_size
        with path.open("rb") as source:
            archive.addfile(member, source)
        return
    else:
        raise ValueError(f"Unsupported build entry: {name}")
    archive.addfile(member)


def export(web: Path, destination: Path) -> dict[str, str | int]:
    web = directory(web)
    next_dir = directory(web / ".next")
    standalone = directory(next_dir / "standalone")
    server = standalone / ENTRY_POINT
    if not server.is_file() or server.resolve(strict=True) != server:
        raise ValueError(f"Missing Open Evals standalone server at {server}")
    build = (next_dir / "BUILD_ID").read_bytes()
    if not build.strip() or (standalone / APP / ".next/BUILD_ID").read_bytes() != build:
        raise ValueError(
            "The static assets and standalone server must come from the same build"
        )
    build_id = build.decode("utf-8").strip()
    static = directory(next_dir / "static")
    if (
        build_id in {".", ".."}
        or Path(build_id).name != build_id
        or not (static / build_id / "_buildManifest.js").is_file()
    ):
        raise ValueError(
            "The static assets must contain the standalone build's manifest"
        )
    trees = [
        (standalone, PurePosixPath()),
        (static, APP / ".next/static"),
    ]
    public = web / "public"
    if public.exists() or public.is_symlink():
        trees.append((directory(public), APP / "public"))

    destination = destination.parent.resolve(strict=True) / destination.name
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(destination)
    for root, prefix in trees:
        if destination.is_relative_to(root):
            raise ValueError("Write the archive outside the packaged build directories")
        if prefix.parts:
            existing = standalone / prefix
            if existing.exists() or existing.is_symlink():
                raise ValueError(f"Unexpected pre-copied assets at {existing}")

    count = 0
    with NamedTemporaryFile(dir=destination.parent) as output:
        with (
            GzipFile(fileobj=output, filename="", mode="wb", mtime=0) as compressed,
            tar_open(fileobj=compressed, mode="w|") as archive,
        ):
            for root, prefix in trees:
                for path, name, info in entries(root, prefix):
                    append_file(archive, root, prefix, path, name, info)
                    count += 1
        output.flush()
        output.seek(0)
        checksum = file_digest(output, "sha256").hexdigest()
        size = os.fstat(output.fileno()).st_size
        os.link(output.name, destination)
    return {
        "sha256": checksum,
        "bytes": size,
        "entries": count,
        "buildId": build_id,
        "entryPoint": ENTRY_POINT.as_posix(),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--web-dir", type=Path, default=Path("apps/web"))
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(export(args.web_dir, args.out)))
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(2, f"{error}\n")
