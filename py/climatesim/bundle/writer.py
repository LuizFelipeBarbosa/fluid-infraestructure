"""The bundle writer: one directory, deterministically encoded, content-addressed.

A bundle is a directory, not an archive — it works unchanged as a local path, an S3 prefix or a
static web root. Layers are flat row-major little-endian arrays, gzipped with a zeroed timestamp so
identical content always produces identical bytes, which is what makes `bundleId` a content hash
rather than a build stamp. provenance.json is the one deliberately non-deterministic file (it
records fetch time), so it is covered by checksums.txt but excluded from the identity.
"""

from __future__ import annotations

import gzip
import hashlib
import json
from pathlib import Path
from typing import Any

import numpy as np

from climatesim.bundle.manifest import validate_manifest


def write_bundle(
    out_dir: Path,
    manifest: dict[str, Any],
    z: np.ndarray,
    provenance: dict[str, Any],
    force: bool = False,
) -> Path:
    """Write a csb/0 bundle directory. `manifest` arrives with bundleId unset."""
    if z.dtype != np.float32:
        raise TypeError(f"z must be float32 at the writer boundary, got {z.dtype}")
    ny, nx = manifest["grid"]["ny"], manifest["grid"]["nx"]
    if z.shape != (ny, nx):
        raise ValueError(f"z shape {z.shape} does not match manifest grid {(ny, nx)}")

    raw = np.ascontiguousarray(z, dtype="<f4").tobytes()
    manifest["layers"] = [
        {
            "id": "z",
            "path": "layers/z.f32.gz",
            "dtype": "f32",
            "sha256": hashlib.sha256(raw).hexdigest(),
        }
    ]
    manifest["bundleId"] = _content_id(manifest, [raw])
    validate_manifest(manifest)

    if out_dir.exists():
        if not force:
            raise FileExistsError(f"{out_dir} already exists — pass --force to overwrite it")
        _remove_bundle_dir(out_dir)

    (out_dir / "layers").mkdir(parents=True)
    (out_dir / "layers" / "z.f32.gz").write_bytes(gzip.compress(raw, mtime=0))
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    (out_dir / "provenance.json").write_text(
        json.dumps(provenance, indent=2, sort_keys=True) + "\n"
    )
    _write_checksums(out_dir)
    return out_dir


def _content_id(manifest: dict[str, Any], layer_payloads: list[bytes]) -> str:
    """sha256 over the canonical manifest (bundleId blanked) plus every decompressed layer."""
    canonical = dict(manifest, bundleId="")
    digest = hashlib.sha256(
        json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode()
    )
    for payload in layer_payloads:
        digest.update(payload)
    return f"sha256:{digest.hexdigest()}"


def _write_checksums(out_dir: Path) -> None:
    lines = []
    for path in sorted(out_dir.rglob("*")):
        if path.is_file() and path.name != "checksums.txt":
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            lines.append(f"{digest}  {path.relative_to(out_dir).as_posix()}")
    (out_dir / "checksums.txt").write_text("\n".join(lines) + "\n")


def _remove_bundle_dir(out_dir: Path) -> None:
    """Refuses to recursively delete anything that does not look like a bundle we wrote."""
    if not (out_dir / "manifest.json").is_file():
        raise FileExistsError(
            f"{out_dir} exists and does not look like a bundle (no manifest.json) — "
            "not deleting it, even with --force"
        )
    for path in sorted(out_dir.rglob("*"), reverse=True):
        path.unlink() if path.is_file() else path.rmdir()
    out_dir.rmdir()
