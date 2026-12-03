"""Verify and stage a self-hosted Open Evals release without network access."""

import argparse
import json
import platform
import re
import shutil
import tarfile
from hashlib import file_digest, sha256
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

SCHEMA = "open-evals-self-hosted-release-v1"
COMPONENT_SCHEMA = "open-evals-self-hosted-release-v2"
PLATFORMS = {"x86_64": "linux/amd64", "aarch64": "linux/arm64"}
ELF_MACHINES = {"linux/amd64": 62, "linux/arm64": 183}
WORKERS = "open-evals-workers/"
PIN = "engine-release/wheel-pin.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_artifact(stream, expected, label):
    require(
        file_digest(stream, "sha256").hexdigest() == expected,
        f"{label} SHA-256 mismatch",
    )
    stream.seek(0)


def artifact(directory, record):
    name = record["file"]
    require(
        Path(name).name == name and name not in {".", ".."},
        "Artifact needs a plain filename",
    )
    return directory / name


def verify_web(archive, build_id, target):
    names = {member.name.removeprefix("./"): member for member in archive}
    build = (
        archive.extractfile(names["apps/web/.next/BUILD_ID"]).read().decode().strip()
    )
    require(build and build == build_id, "Standalone web BUILD_ID mismatch")
    for path in (
        "apps/web/server.js",
        f"apps/web/.next/static/{build}/_buildManifest.js",
    ):
        require(
            path in names and names[path].isfile(),
            f"Missing standalone web file: {path}",
        )
    for path, member in names.items():
        if member.isfile() and re.search(r"\.(?:node|so(?:\.[0-9.]+)?)$", path):
            header = archive.extractfile(member).read(20)
            require(
                len(header) == 20
                and header.startswith(b"\x7fELF\x02\x01")
                and int.from_bytes(header[18:20], "little") == ELF_MACHINES[target],
                f"Web native dependency does not match {target}: {path}",
            )


def verify_headless(archive, wheel_sha256):
    members = archive.getmembers()
    require(
        all(
            (member.name == WORKERS.rstrip("/") or member.name.startswith(WORKERS))
            and ".." not in PurePosixPath(member.name).parts
            and (member.isfile() or member.isdir())
            for member in members
        ),
        "Unexpected top-level path in the headless archive",
    )
    pin = archive.extractfile(WORKERS + PIN).read()
    wheel = json.loads(pin)
    require(
        wheel["schema"] == "open-evals-engine-wheel-pin-v1",
        "Unexpected wheel pin schema",
    )
    require(wheel["wheel_sha256"] == wheel_sha256, "Headless wheel pin mismatch")
    (member,) = [
        member
        for member in members
        if member.name.startswith(WORKERS + "engine-release/")
        and member.name.endswith(".whl")
    ]
    require(member.isfile(), "Headless wheel must be a regular file")
    verify_artifact(archive.extractfile(member), wheel_sha256, "Headless wheel")
    require(archive.getmember(WORKERS + "open-evals").isfile(), "Missing headless CLI")
    return pin, archive.extractfile(WORKERS + "SHA256SUMS").read()


def verify_images(archive, target, roles, pin, checksums):
    rows = json.load(archive.extractfile("manifest.json"))
    require(
        set(roles) == {"engine", "system"}, "Release requires both worker image roles"
    )
    by_tag = {tuple(row["RepoTags"]): row for row in rows}
    require(
        len(rows) == 2 and len(by_tag) == 2,
        "Expected exactly two uniquely tagged worker images",
    )
    role_layers = []
    for role, record in roles.items():
        row = by_tag[(record["tag"],)]
        raw = archive.extractfile(row["Config"]).read()
        require(
            "sha256:" + sha256(raw).hexdigest() == record["id"],
            f"{role} image ID mismatch",
        )
        image = json.loads(raw)
        require(
            f"{image['os']}/{image['architecture']}" == target,
            f"{role} image platform mismatch",
        )
        require(
            image["config"]["User"] == "65532:65532",
            f"{role} image must use the worker user",
        )
        entrypoint = image["config"]["Entrypoint"]
        service = "open_evals_engine" if role == "engine" else "system"
        require(
            service in entrypoint
            and "serve" in entrypoint
            and entrypoint[-2:]
            == ["--distribution-pin", "/opt/open-evals-engine.pin.json"],
            f"{role} image entrypoint mismatch",
        )
        role_layers.append(row["Layers"])

    expected = {
        "opt/open-evals-engine.pin.json": pin,
        "opt/open-evals/SHA256SUMS": checksums,
    }
    shared = set(role_layers[0]) & set(role_layers[1])
    found = set()
    for layer in sorted(shared):
        with tarfile.open(fileobj=archive.extractfile(layer), mode="r|*") as runtime:
            for entry in runtime:
                path = entry.name.removeprefix("./")
                if path in expected:
                    require(
                        entry.isfile()
                        and runtime.extractfile(entry).read() == expected[path],
                        f"Image binding mismatch: {path}",
                    )
                    found.add(path)
    require(
        found == expected.keys(),
        "Worker images must carry the headless wheel pin and manifest",
    )


def verify_database(archive, files):
    require(
        len(files) >= 1 and files == sorted(set(files)),
        "Expected an ordered list of database migrations",
    )
    require(
        all(re.fullmatch(r"[0-9]+_[a-z0-9_]+\.sql", name) for name in files),
        "Unexpected migration filename",
    )
    expected = {"inspect-workspace-db.sql", *(f"migrations/{name}" for name in files)}
    members = archive.getmembers()
    require(
        len(members) == len(expected)
        and {member.name for member in members} == expected
        and all(member.isfile() and member.size > 0 for member in members),
        "Database archive must contain the declared migrations and inspection script",
    )


def verify_compatibility(directory, binding, receipt):
    with artifact(directory, binding).open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    require(
        len(raw) <= 1024 * 1024, "Runtime compatibility receipt exceeds its size limit"
    )
    checksum = sha256(raw).hexdigest()
    require(
        checksum == binding["sha256"], "Runtime compatibility receipt SHA-256 mismatch"
    )
    evidence = json.loads(raw)
    expected = {
        "webSourceTree": receipt["source_trees"]["web"],
        "workerSourceTree": receipt["source_trees"]["workers"],
        "webBuildId": receipt["build_id"],
        "webArchiveSha256": receipt["web_sha256"],
        "workerHeadlessArchiveSha256": receipt["headless_sha256"],
        "workerImageArchiveSha256": receipt["images_sha256"],
        "workerImageConfigDigests": {
            role: pin["id"] for role, pin in receipt["image_roles"].items()
        },
    }
    packaged = evidence["packaged"]
    require(
        all(evidence.get(name) == value for name, value in expected.items())
        and packaged["wheelSha256"] == receipt["engine_wheel_sha256"]
        and packaged["workerSourceSha256"] == receipt["worker_manifest_sha256"],
        "Runtime compatibility receipt does not bind this web and worker release",
    )
    require(
        packaged["engine"]["passed"] is True and packaged["system"]["passed"] is True,
        "Runtime compatibility receipt requires passing engine and system checks",
    )
    return checksum


def install(stage, destination, web, headless, database, images, receipt):
    web.extractall(stage / "web", filter="data")
    headless.extractall(stage, filter="data")
    database.extractall(stage / "database", filter="data")
    images.seek(0)
    with (stage / "worker-images.tar.gz").open("xb") as target:
        shutil.copyfileobj(images, target)
    with (stage / "worker-images.tar.gz").open("rb") as target:
        verify_artifact(target, receipt["images_sha256"], "Staged worker images")
    (stage / "installation.json").write_text(json.dumps(receipt, indent=2) + "\n")
    destination.mkdir(mode=0o700)
    try:
        stage.replace(destination)
    except OSError:
        destination.rmdir()
        raise


def run(args):
    target = args.platform
    if target is None and platform.system() == "Linux":
        target = PLATFORMS.get(platform.machine())
    require(target is not None, "Select a Linux target with --platform")
    raw_manifest = args.manifest.read_bytes()
    manifest_hash = sha256(raw_manifest).hexdigest()
    if args.manifest_sha256 is not None:
        require(
            manifest_hash == args.manifest_sha256, "Release manifest SHA-256 mismatch"
        )
    manifest = json.loads(raw_manifest)
    schema = manifest["schema"]
    require(schema in (SCHEMA, COMPONENT_SCHEMA), "Unsupported release manifest schema")
    if schema == SCHEMA:
        require(
            re.fullmatch(r"[a-f0-9]{40}", manifest["source_tree"]),
            "Invalid release source tree",
        )
        lineage = {"source_tree": manifest["source_tree"]}
    else:
        trees = manifest["source_trees"]
        require(
            "source_tree" not in manifest
            and isinstance(trees, dict)
            and set(trees) == {"web", "workers", "database"}
            and all(
                isinstance(tree, str) and re.fullmatch(r"[a-f0-9]{40}", tree)
                for tree in trees.values()
            ),
            "Invalid release component source trees",
        )
        lineage = {"source_trees": trees}
    require(target in manifest["platforms"], f"Release has no artifacts for {target}")
    release = manifest["platforms"][target]
    web_record = release["web"]
    images_record = release["images"]
    workers_record = manifest["headless"]
    database_record = manifest["database"]
    wheel_sha256 = manifest["engine_wheel_sha256"]
    roles = release["image_roles"]
    destination = args.out
    if destination is not None:
        require(
            not destination.exists() and not destination.is_symlink(),
            "Output directory already exists",
        )

    with (
        artifact(args.artifacts, web_record).open("rb") as web_stream,
        artifact(args.artifacts, workers_record).open("rb") as headless_stream,
        artifact(args.artifacts, images_record).open("rb") as images_stream,
        artifact(args.artifacts, database_record).open("rb") as database_stream,
    ):
        verify_artifact(web_stream, web_record["sha256"], "Web archive")
        verify_artifact(headless_stream, workers_record["sha256"], "Headless archive")
        verify_artifact(images_stream, images_record["sha256"], "Worker image archive")
        verify_artifact(database_stream, database_record["sha256"], "Database archive")
        with (
            tarfile.open(fileobj=web_stream) as web,
            tarfile.open(fileobj=headless_stream) as headless,
            tarfile.open(fileobj=images_stream) as images,
            tarfile.open(fileobj=database_stream) as database,
        ):
            verify_web(web, release["build_id"], target)
            pin, checksums = verify_headless(headless, wheel_sha256)
            verify_images(images, target, roles, pin, checksums)
            verify_database(database, database_record["migrations"])
            receipt = {
                "schema": schema,
                "manifest_sha256": manifest_hash,
                **lineage,
                "platform": target,
                "build_id": release["build_id"],
                "web_sha256": web_record["sha256"],
                "headless_sha256": workers_record["sha256"],
                "images_sha256": images_record["sha256"],
                "database_sha256": database_record["sha256"],
                "migrations": database_record["migrations"],
                "engine_wheel_sha256": wheel_sha256,
                "worker_manifest_sha256": sha256(checksums).hexdigest(),
                "image_roles": roles,
                "staged": destination is not None,
            }
            if schema == COMPONENT_SCHEMA:
                receipt["compatibility_receipt_sha256"] = verify_compatibility(
                    args.artifacts, release["compatibility"], receipt
                )
            if destination is not None:
                with TemporaryDirectory(
                    prefix=".open-evals-release-", dir=destination.parent
                ) as temp:
                    install(
                        Path(temp),
                        destination,
                        web,
                        headless,
                        database,
                        images_stream,
                        receipt,
                    )
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--manifest", type=Path, required=True, help="Approved release manifest"
    )
    parser.add_argument(
        "--manifest-sha256", help="Independently retained digest of the manifest"
    )
    parser.add_argument(
        "--artifacts",
        type=Path,
        required=True,
        help="Directory holding the selected release archives",
    )
    parser.add_argument(
        "--platform",
        choices=sorted(PLATFORMS.values()),
        help="Target platform, defaulting to the local Linux architecture",
    )
    parser.add_argument(
        "--out",
        type=Path,
        help="New staging directory. Omit to verify without extracting.",
    )
    try:
        run(parser.parse_args())
    except (
        OSError,
        EOFError,
        KeyError,
        TypeError,
        ValueError,
        tarfile.TarError,
    ) as error:
        parser.exit(1, f"Open Evals release: {error}\n")
