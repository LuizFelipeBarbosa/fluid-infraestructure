"""Bundle validation and inspection: schema, checksums, identity, physical invariants.

`csim validate` is what "the pipeline worked" MEANS — a bundle nobody validated is a directory of
plausible bytes. Checks run in dependency order and all of them run even after a failure, so one
broken layer reports every consequence at once rather than one per invocation.
"""

from __future__ import annotations

import gzip
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import jsonschema
import numpy as np

from climatesim.bundle.manifest import schema
from climatesim.bundle.writer import _content_id


@dataclass(frozen=True)
class Check:
    name: str
    ok: bool
    detail: str


@dataclass(frozen=True)
class Report:
    checks: list[Check]

    @property
    def ok(self) -> bool:
        return all(c.ok for c in self.checks)


def load_manifest(bundle_dir: Path) -> dict[str, Any]:
    return json.loads((bundle_dir / "manifest.json").read_text())


def load_z(bundle_dir: Path, manifest: dict[str, Any]) -> np.ndarray:
    layer = next(la for la in manifest["layers"] if la["id"] == "z")
    raw = gzip.decompress((bundle_dir / layer["path"]).read_bytes())
    grid = manifest["grid"]
    return np.frombuffer(raw, dtype="<f4").reshape(grid["ny"], grid["nx"])


def validate_bundle(bundle_dir: Path) -> Report:
    checks: list[Check] = []

    def check(name: str, ok: bool, detail: str = "") -> bool:
        checks.append(Check(name, ok, detail))
        return ok

    try:
        manifest = load_manifest(bundle_dir)
    except (OSError, json.JSONDecodeError) as exc:
        check("manifest.json parses", False, str(exc))
        return Report(checks)
    check("manifest.json parses", True)

    try:
        jsonschema.validate(manifest, schema(), cls=jsonschema.Draft202012Validator)
        check("manifest matches spec/csb-0.schema.json", True)
    except jsonschema.ValidationError as exc:
        check("manifest matches spec/csb-0.schema.json", False, exc.message)
        return Report(checks)

    _check_checksums(bundle_dir, check)

    # Layer decode + identity.
    layer = next(la for la in manifest["layers"] if la["id"] == "z")
    grid = manifest["grid"]
    try:
        raw = gzip.decompress((bundle_dir / layer["path"]).read_bytes())
    except (OSError, gzip.BadGzipFile) as exc:
        check("z layer decodes", False, str(exc))
        return Report(checks)

    expected_bytes = grid["nx"] * grid["ny"] * 4
    if not check(
        "z layer is ny*nx float32 samples",
        len(raw) == expected_bytes,
        f"{len(raw)} bytes vs expected {expected_bytes}",
    ):
        return Report(checks)

    check(
        "z layer matches its manifest sha256",
        hashlib.sha256(raw).hexdigest() == layer["sha256"],
        "decompressed payload hash differs from manifest.layers[z].sha256",
    )
    check(
        "bundleId is the content hash",
        _content_id(manifest, [raw]) == manifest["bundleId"],
        "recomputed identity differs — manifest or layers edited after writing",
    )

    # Physical invariants of the field itself.
    z = np.frombuffer(raw, dtype="<f4").reshape(grid["ny"], grid["nx"])
    check("z is finite everywhere", bool(np.isfinite(z).all()), "NaN or Inf would NaN the domain")
    check(
        "z is datum-relative and non-negative",
        bool((z >= 0).all()),
        f"min {z.min():.3f} — datumOffsetM should have absorbed this",
    )

    bits = grid["zQuantBits"]
    scaled = z.astype(np.float64) * 2.0**bits
    check(
        f"z is quantised to 2^-{bits} m",
        bool((scaled == np.round(scaled)).all()),
        "a sample is not an integer multiple of the quantum — fp32 exactness is lost",
    )
    check(
        "z magnitude stays within the exact-representability bound",
        bool((np.abs(scaled) < 2.0**24).all()),
        f"max |z| {np.abs(z).max():.1f} m needs more than 24 mantissa bits at 2^-{bits}",
    )

    return Report(checks)


def _check_checksums(bundle_dir: Path, check) -> None:
    path = bundle_dir / "checksums.txt"
    if not path.is_file():
        check("checksums.txt present", False, "missing")
        return
    check("checksums.txt present", True)

    listed: dict[str, str] = {}
    for line in path.read_text().splitlines():
        digest, _, rel = line.partition("  ")
        listed[rel] = digest

    on_disk = {
        p.relative_to(bundle_dir).as_posix()
        for p in bundle_dir.rglob("*")
        if p.is_file() and p.name != "checksums.txt"
    }
    check(
        "checksums.txt lists exactly the files present",
        set(listed) == on_disk,
        f"listed-not-present {sorted(set(listed) - on_disk)}, "
        f"present-not-listed {sorted(on_disk - set(listed))}",
    )
    mismatched = [
        rel
        for rel, digest in listed.items()
        if (bundle_dir / rel).is_file()
        and hashlib.sha256((bundle_dir / rel).read_bytes()).hexdigest() != digest
    ]
    check("every checksum matches", not mismatched, f"mismatched: {mismatched}")


def summarise(bundle_dir: Path) -> str:
    """Human-readable one-screen summary for `csim inspect`."""
    manifest = load_manifest(bundle_dir)
    z = load_z(bundle_dir, manifest)
    g, q, cap = manifest["grid"], manifest["quality"], manifest["capabilities"]

    lines = [
        f"bundle     {bundle_dir.name}   ({manifest['csbVersion']})",
        f"id         {manifest['bundleId'][:23]}…",
        f"grid       {g['nx']}x{g['ny']} @ {g['dx']:g} m   EPSG:{g['crs']['epsg']}"
        f"   origin ({g['originX']:.1f}, {g['originY']:.1f})",
        f"elevation  {g['datumOffsetM'] + z.min():.1f} – {g['datumOffsetM'] + z.max():.1f} m"
        f"   (datum offset {g['datumOffsetM']:g} m, quantum 2^-{g['zQuantBits']})",
        f"source     {q['demSource']} ({q['demType']}, built-up RMSE {q['demBuiltUpRmseM']:g} m,"
        f" coverage {q['coverageFraction']:.3f})",
        f"tier       {cap['fidelityTier']}   simulate={cap['simulate']}"
        f"   bareEarth={cap['bareEarth']}",
    ]
    for w in q.get("warnings", []):
        lines.append(f"warning    {w}")
    lines.append(f"disclaimer {manifest['disclaimer']}")
    return "\n".join(lines)
