"""Manifest construction, the normative z quantisation, and schema access.

The spec file at `spec/csb-0.schema.json` is the single normative artefact — owned by neither the
Python nor the TypeScript half. This module reads it from the repository; there is deliberately no
vendored copy to drift.

QUANTISATION. The solver's well-balancedness gate (lake at rest) is exact only if every elevation,
every water surface, and every difference between them is representable in fp32. Sterbenz's lemma
does not cover a deep surface over a shallow bed, so exactness must come from the operands: z is
datum-relative and every sample is an integer multiple of 2^-zQuantBits metres, with fewer than
2^24 quanta of magnitude. The writer picks the finest zQuantBits the relief range permits (16 bits,
0.015 mm, for ranges under 256 m — coarser only for extreme relief).
"""

from __future__ import annotations

import json
from functools import cache
from pathlib import Path
from typing import Any

import jsonschema
import numpy as np

DISCLAIMER = (
    "This product is not for navigation, regulatory, permitting, or other legal purposes."
)

_MANTISSA_BITS = 24
_MAX_QUANT_BITS = 16
_MIN_QUANT_BITS = 10  # relief range beyond 16 km does not exist on Earth


def quantise(z_datum_relative: np.ndarray) -> tuple[np.ndarray, int]:
    """Quantise datum-relative elevations; returns (float32 array, zQuantBits)."""
    z = np.asarray(z_datum_relative, dtype=np.float64)
    span = float(np.max(np.abs(z))) if z.size else 0.0

    bits = _MAX_QUANT_BITS
    while bits >= _MIN_QUANT_BITS and span * 2.0**bits >= 2.0**_MANTISSA_BITS:
        bits -= 1
    if bits < _MIN_QUANT_BITS:
        raise ValueError(f"elevation span {span:.0f} m has no valid quantisation — bad datum?")

    quantum = 2.0**-bits
    # Round-to-quantum in f64 is exact; the f32 cast is lossless because every multiple fits the
    # 24-bit mantissa by construction. That chain is what the reader re-asserts.
    return (np.round(z / quantum) * quantum).astype(np.float32), bits


def build_manifest(
    *,
    grid: dict[str, Any],
    layers: list[dict[str, Any]],
    quality: dict[str, Any],
    capabilities: dict[str, Any],
    attribution: list[str],
) -> dict[str, Any]:
    manifest = {
        "csbVersion": "csb/0",
        "bundleId": "",  # filled by the writer from the content hash
        "grid": grid,
        "layers": layers,
        "quality": quality,
        "capabilities": capabilities,
        # The solver's shipped defaults. theta lands properly with the M2 sweep; until then this
        # records what every benchmark runs.
        "solverHints": {
            "theta": 0.8,
            "alphaCfl": 0.5,
            "wetDryM": 2e-4,
            "dtIntervalSteps": 16,
            "maxDepthForDtM": 3.0,
        },
        "attribution": attribution,
        "disclaimer": DISCLAIMER,
    }
    return manifest


def validate_manifest(manifest: dict[str, Any]) -> None:
    """Raises jsonschema.ValidationError on any deviation from the spec."""
    jsonschema.validate(manifest, schema(), cls=jsonschema.Draft202012Validator)


@cache
def schema() -> dict[str, Any]:
    return json.loads(_spec_path().read_text())


def _spec_path() -> Path:
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "spec" / "csb-0.schema.json"
        if candidate.is_file():
            return candidate
    raise FileNotFoundError(
        "spec/csb-0.schema.json not found above this package — climatesim must run from the "
        "repository (uv run --project py), because the spec is normative and never vendored."
    )
