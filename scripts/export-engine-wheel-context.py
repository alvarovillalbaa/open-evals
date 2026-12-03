"""Transfer a pinned Open Evals wheel as an offline build context."""

import argparse
import gzip
import io
import json
import os
import re
import subprocess
import sys
import tarfile
from hashlib import sha256
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

WHEEL_BYTES = 4 * 1024 * 1024
PIN_BYTES = 128 * 1024
CONTEXT_BYTES = WHEEL_BYTES + PIN_BYTES + 64 * 1024
SHA256 = re.compile(r"[0-9a-f]{64}")
WHEEL_NAME = re.compile(
    r"open_evals_engine-[A-Za-z0-9.+!_]+(?:-\d[A-Za-z0-9_]*)?-py3-none-any\.whl"
)
PIN_NAME = "wheel-pin.json"
MANIFEST_NAME = "SHA256SUMS"
HEADLESS_BYTES = 12 * 1024 * 1024
APK_BYTES = 32 * 1024 * 1024
APK_CATALOG_BYTES = 128 * 1024
APK_ARCHITECTURES = {"linux/arm64": "aarch64", "linux/amd64": "x86_64"}


def bounded(path, maximum):
    with path.open("rb") as stream:
        data = stream.read(maximum + 1)
    if len(data) > maximum:
        raise ValueError(f"Input exceeds its size limit: {path.name}")
    return data


def digest(raw):
    return sha256(raw).hexdigest()


def manifest(files):
    return "".join(
        f"{digest(raw)}  {name}\n" for name, raw in sorted(files.items())
    ).encode()


def check_wheel(name, wheel, pin_bytes):
    pin = json.loads(pin_bytes)
    if (
        not isinstance(pin, dict)
        or pin.get("schema") != "open-evals-engine-wheel-pin-v1"
        or pin.get("distribution") != "open-evals-engine"
        or not isinstance(pin.get("version"), str)
        or not WHEEL_NAME.fullmatch(name)
        or not name.startswith(f"open_evals_engine-{pin['version']}-")
    ):
        raise ValueError("Expected an Open Evals engine wheel and its pin")
    if digest(wheel) != pin.get("wheel_sha256"):
        raise ValueError("Wheel SHA-256 does not match its pin")


def pack(wheel, pin, output):
    raw_wheel = bounded(wheel, WHEEL_BYTES)
    raw_pin = bounded(pin, PIN_BYTES)
    check_wheel(wheel.name, raw_wheel, raw_pin)
    files = {f"wheel/{wheel.name}": raw_wheel, PIN_NAME: raw_pin}
    files[MANIFEST_NAME] = manifest(files)
    with TemporaryDirectory(prefix=".wheel-context-", dir=output.parent) as temporary:
        staged = Path(temporary) / "context.tar.gz"
        with (
            staged.open("xb") as stream,
            gzip.GzipFile(
                filename="", fileobj=stream, mode="wb", mtime=0
            ) as compressed,
            tarfile.open(
                fileobj=compressed, mode="w|", format=tarfile.USTAR_FORMAT
            ) as archive,
        ):
            for name, raw in sorted(files.items()):
                member = tarfile.TarInfo(name)
                member.size = len(raw)
                member.mode = 0o444
                archive.addfile(member, io.BytesIO(raw))
        output.hardlink_to(staged)


def unpack(archive, expected_sha, pin, output):
    raw = bounded(archive, CONTEXT_BYTES)
    if not SHA256.fullmatch(expected_sha) or digest(raw) != expected_sha:
        raise ValueError("Wheel context SHA-256 does not match")
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as compressed:
        expanded = compressed.read(CONTEXT_BYTES + 1)
    if len(expanded) > CONTEXT_BYTES:
        raise ValueError("Expanded wheel context exceeds its size limit")

    files = {}
    with tarfile.open(fileobj=io.BytesIO(expanded), mode="r:") as bundle:
        for member in bundle:
            name = member.name
            wheel = name.startswith("wheel/") and WHEEL_NAME.fullmatch(
                name.removeprefix("wheel/")
            )
            limits = {PIN_NAME: PIN_BYTES, MANIFEST_NAME: 1024}
            maximum = WHEEL_BYTES if wheel else limits.get(name, 0)
            if (
                not member.isfile()
                or name in files
                or not 0 < member.size <= maximum
                or len(files) >= 3
            ):
                raise ValueError("Unexpected wheel context member")
            files[name] = bundle.extractfile(member).read()
    incoming_manifest = files.pop(MANIFEST_NAME, None)
    if len(files) != 2 or incoming_manifest != manifest(files):
        raise ValueError("Wheel context manifest does not match")
    if files.get(PIN_NAME) != bounded(pin, PIN_BYTES):
        raise ValueError("Wheel context pin does not match the consumer pin")
    (wheel_name,) = (name for name in files if name != PIN_NAME)
    check_wheel(wheel_name.removeprefix("wheel/"), files[wheel_name], files[PIN_NAME])

    if output.exists() or output.is_symlink():
        raise FileExistsError(output)
    with TemporaryDirectory(prefix=".wheel-context-", dir=output.parent) as temporary:
        context = Path(temporary) / "context"
        (context / "wheel").mkdir(parents=True)
        files[MANIFEST_NAME] = incoming_manifest
        for name, data in files.items():
            target = context / name
            target.write_bytes(data)
            target.chmod(0o444)
        context.rename(output)
    return output / wheel_name


def install(archive, expected_sha, pin, output):
    """Install and attest a context before exposing its package directory."""
    output = output.absolute()
    if output.exists() or output.is_symlink():
        raise FileExistsError(output)
    with TemporaryDirectory(prefix=".wheel-install-", dir=output.parent) as temporary:
        stage = Path(temporary)
        context = stage / "context"
        wheel = unpack(archive, expected_sha, pin, context)
        site = stage / "site-packages"
        pip = subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                "-m",
                "pip",
                "--isolated",
                "--disable-pip-version-check",
                "--no-cache-dir",
                "install",
                "--no-index",
                "--no-deps",
                "--no-compile",
                "--target",
                str(site),
                str(wheel),
            ],
            env={**os.environ, "PIP_CONFIG_FILE": os.devnull, "TMPDIR": str(stage)},
            stdout=subprocess.DEVNULL,
            timeout=120,
        )
        if pip.returncode:
            raise ValueError(f"Wheel installation failed (exit {pip.returncode})")
        installed_pin = site / PIN_NAME
        with installed_pin.open("xb") as handle:
            handle.write(bounded(context / PIN_NAME, PIN_BYTES))
        subprocess.run(
            [
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-c",
                "import json, sys\n"
                "from pathlib import Path\n"
                "site = Path(sys.argv[1]).resolve()\n"
                "sys.path.insert(0, str(site))\n"
                "from open_evals_engine.distribution import verify_installed_engine\n"
                "pin = json.loads((site / sys.argv[2]).read_bytes())\n"
                "result = verify_installed_engine(pin, require_wheel_receipt=True)\n"
                "if Path(result['origin']) != site / 'open_evals_engine':\n"
                "    raise ValueError('Unexpected installed engine origin')\n",
                str(site),
                PIN_NAME,
            ],
            check=True,
            timeout=30,
        )
        output.mkdir()
        try:
            destination = output / site.name
            site.rename(destination)
        except OSError:
            output.rmdir()
            raise
    return destination


def worker_image_files(headless):
    with gzip.GzipFile(fileobj=io.BytesIO(headless)) as stream:
        expanded = stream.read(HEADLESS_BYTES + 1)
    if len(expanded) > HEADLESS_BYTES:
        raise ValueError("Expanded headless archive exceeds its size limit")
    root = "open-evals-workers/"
    release = "engine-release/"
    files = {}
    with tarfile.open(fileobj=io.BytesIO(expanded), mode="r:") as archive:
        for entry in archive:
            name = entry.name.removeprefix(root)
            path = PurePosixPath(name)
            if (
                not entry.name.startswith(root)
                or not entry.isfile()
                or not name
                or name != path.as_posix()
                or path.is_absolute()
                or ".." in path.parts
                or name in files
            ):
                raise ValueError(f"Invalid headless archive entry: {entry.name}")
            files[name] = archive.extractfile(entry).read()
    if files.pop(MANIFEST_NAME, None) != manifest(files):
        raise ValueError("Headless checksum manifest does not match the archive")
    wheels = [
        name for name in files if name.startswith(release) and name.endswith(".whl")
    ]
    if len(wheels) != 1:
        raise ValueError("The headless archive must contain one engine wheel")
    (wheel,) = wheels
    wheel_bytes = files[wheel]
    wheel_name = wheel.removeprefix(release)
    pin_bytes = files[release + PIN_NAME]
    if len(wheel_bytes) > WHEEL_BYTES or len(pin_bytes) > PIN_BYTES:
        raise ValueError("Headless wheel and pin exceed their size limits")
    check_wheel(wheel_name, wheel_bytes, pin_bytes)
    return {
        "open-evals-workers.tar.gz": headless,
        "engine-pin.json": pin_bytes,
        f"wheel/{wheel_name}": wheel_bytes,
    }


def worker_apk_pins(catalog, architecture):
    rows = json.loads(catalog)
    if not isinstance(rows, list) or not 1 <= len(rows) <= 128:
        raise ValueError("Expected a list of pinned Alpine runtime packages")
    pins = {}
    for row in rows:
        path = urlsplit(row["url"]).path.rsplit("/", 2)
        name = f"{row['name']}-{row['version']}.apk"
        if (
            path[1:] != [architecture, name]
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.+-]+\.apk", name)
            or name in pins
            or not SHA256.fullmatch(row["sha256"])
        ):
            raise ValueError(f"Invalid or wrong-architecture APK pin: {name}")
        pins[name] = row["sha256"]
    return pins


def verify_worker_apk(name, raw, architecture):
    # Alpine v2 places the signature and package metadata before the payload.
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
        header = stream.read(128 * 1024)
    with tarfile.open(fileobj=io.BytesIO(header), mode="r:", ignore_zeros=True) as apk:
        for entry in apk:
            if entry.name != ".PKGINFO":
                continue
            if not entry.isfile() or not 0 < entry.size <= 32 * 1024:
                break
            fields = dict(
                line.split(" = ", 1)
                for line in apk.extractfile(entry).read().decode().splitlines()
                if " = " in line
            )
            actual = f"{fields.get('pkgname')}-{fields.get('pkgver')}.apk"
            if actual == name and fields.get("arch") in {architecture, "noarch"}:
                return
            break
    raise ValueError(f"Alpine package metadata does not match {architecture}: {name}")


def prepare_worker_image(args):
    headless = bounded(args.headless, HEADLESS_BYTES)
    if digest(headless) != args.headless_sha256:
        raise ValueError("Headless archive SHA-256 does not match")
    catalog = bounded(args.apk_catalog, APK_CATALOG_BYTES)
    if digest(catalog) != args.apk_catalog_sha256:
        raise ValueError("APK catalog SHA-256 does not match")
    files = worker_image_files(headless)
    architecture = APK_ARCHITECTURES[args.platform]
    pins = worker_apk_pins(catalog, architecture)
    output = args.out.absolute()
    if output.exists() or output.is_symlink():
        raise FileExistsError(output)
    with TemporaryDirectory(
        prefix=".worker-image-context-", dir=output.parent
    ) as stage:
        context = Path(stage) / "release"
        (context / "wheel").mkdir(parents=True)
        (context / "apks").mkdir()
        sums = []
        for name, raw in files.items():
            (context / name).write_bytes(raw)
            sums.append(f"{digest(raw)}  {name}\n")
        package_bytes = 0
        for name, expected in sorted(pins.items()):
            raw = bounded(args.apks / name, APK_BYTES)
            package_bytes += len(raw)
            if package_bytes > 128 * 1024 * 1024:
                raise ValueError(
                    "Alpine runtime packages exceed the context size limit"
                )
            if not raw or digest(raw) != expected:
                raise ValueError(f"Alpine package SHA-256 does not match: {name}")
            verify_worker_apk(name, raw, architecture)
            (context / "apks" / name).write_bytes(raw)
            sums.append(f"{expected}  apks/{name}\n")
        release_manifest = "".join(sums).encode()
        (context / MANIFEST_NAME).write_bytes(release_manifest)
        output.mkdir(mode=0o700)
        try:
            context.replace(output)
        except OSError:
            output.rmdir()
            raise
    return {
        "platform": args.platform,
        "headlessSha256": args.headless_sha256,
        "wheelSha256": json.loads(files["engine-pin.json"])["wheel_sha256"],
        "apkCatalogSha256": args.apk_catalog_sha256,
        "apkCount": len(pins),
        "releaseManifestSha256": digest(release_manifest),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    exporter = actions.add_parser("pack")
    exporter.add_argument("--wheel", required=True, type=Path)
    exporter.add_argument("--pin", required=True, type=Path)
    exporter.add_argument("--out", required=True, type=Path)
    for action, description in (
        ("unpack", "Verify and extract the context"),
        ("install", "Verify, install and attest into a new package directory"),
    ):
        consumer = actions.add_parser(action, help=description)
        consumer.add_argument("--archive", required=True, type=Path)
        consumer.add_argument("--archive-sha256", required=True)
        consumer.add_argument("--pin", required=True, type=Path)
        consumer.add_argument("--out", required=True, type=Path)
    image = actions.add_parser(
        "prepare-worker-image", help="Stage a verified Docker build context"
    )
    image.add_argument("--headless", required=True, type=Path)
    image.add_argument("--headless-sha256", required=True)
    image.add_argument("--platform", required=True, choices=APK_ARCHITECTURES)
    image.add_argument("--apk-catalog", required=True, type=Path)
    image.add_argument("--apk-catalog-sha256", required=True)
    image.add_argument("--apks", required=True, type=Path)
    image.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    if args.action == "pack":
        pack(args.wheel, args.pin, args.out)
    elif args.action == "unpack":
        print(unpack(args.archive, args.archive_sha256, args.pin, args.out))
    elif args.action == "prepare-worker-image":
        try:
            print(json.dumps(prepare_worker_image(args)))
        except (
            OSError,
            ValueError,
            TypeError,
            KeyError,
            EOFError,
            tarfile.TarError,
        ) as exc:
            parser.exit(2, f"{exc}\n")
    else:
        print(install(args.archive, args.archive_sha256, args.pin, args.out))
