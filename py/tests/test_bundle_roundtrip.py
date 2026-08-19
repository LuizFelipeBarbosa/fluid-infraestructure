"""Write a synthetic bundle end-to-end, then try to break it. Also keeps the committed fixture
honest: if the writer's format drifts, the fixture fails here before the TS reader ever sees it."""

import json
from pathlib import Path

import pytest

from climatesim.bundle.validate import load_z, validate_bundle
from climatesim.crs import Bbox
from climatesim.prepare import PrepareRequest, prepare

REPO = Path(__file__).resolve().parents[2]
FIXTURE = REPO / "fixtures" / "bundles" / "synthetic-bowl-32.csb"

#: ~320 m square in central Sao Paulo -> a 32-cell-ish grid at dx 10.
TINY = Bbox(west=-46.6350, south=-23.5525, east=-46.6320, north=-23.5497)


def _prepare_tiny(tmp_path: Path) -> Path:
    return prepare(
        PrepareRequest(
            bbox=TINY, dx=10.0, source="synthetic", out_dir=tmp_path, name="tiny", force=False
        )
    )


def test_synthetic_bundle_validates_end_to_end(tmp_path):
    bundle = _prepare_tiny(tmp_path)
    report = validate_bundle(bundle)
    assert report.ok, [c for c in report.checks if not c.ok]


def test_tampered_layer_fails_checksums_and_identity(tmp_path):
    bundle = _prepare_tiny(tmp_path)
    layer = bundle / "layers" / "z.f32.gz"
    raw = bytearray(layer.read_bytes())
    raw[len(raw) // 2] ^= 0xFF
    layer.write_bytes(bytes(raw))
    report = validate_bundle(bundle)
    assert not report.ok


def test_edited_manifest_fails_identity(tmp_path):
    bundle = _prepare_tiny(tmp_path)
    manifest_path = bundle / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["grid"]["datumOffsetM"] += 1
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    report = validate_bundle(bundle)
    failed = {c.name for c in report.checks if not c.ok}
    assert "bundleId is the content hash" in failed


def test_refuses_to_overwrite_without_force(tmp_path):
    _prepare_tiny(tmp_path)
    with pytest.raises(FileExistsError, match="--force"):
        _prepare_tiny(tmp_path)


def test_writing_is_deterministic_apart_from_provenance(tmp_path):
    a = _prepare_tiny(tmp_path / "a")
    b = _prepare_tiny(tmp_path / "b")
    assert (a / "layers" / "z.f32.gz").read_bytes() == (b / "layers" / "z.f32.gz").read_bytes()
    ma = json.loads((a / "manifest.json").read_text())
    mb = json.loads((b / "manifest.json").read_text())
    assert ma == mb  # bundleId included — same content, same identity


@pytest.mark.skipif(not FIXTURE.exists(), reason="committed fixture not generated yet")
def test_committed_fixture_still_validates():
    report = validate_bundle(FIXTURE)
    assert report.ok, [c for c in report.checks if not c.ok]
    manifest = json.loads((FIXTURE / "manifest.json").read_text())
    z = load_z(FIXTURE, manifest)
    assert z.shape == (manifest["grid"]["ny"], manifest["grid"]["nx"])
