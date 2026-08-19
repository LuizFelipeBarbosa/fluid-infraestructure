"""Void filling: the one piece of conditioning that is mandatory before any simulation.

A single nodata cell reaching the GPU NaNs the whole domain within a few substeps — GEDTM30's
nodata is 3.4e38, which is not even a value the solver can clamp. Voids are filled from the nearest
valid cell, which is deliberately the dumbest defensible choice: it invents no relief.

THIS MODULE FILLS NODATA AND NOTHING ELSE. It must never grow a depression fill: in a pluvial
model the depressions ARE the product, and "fill sinks before simulating" is the standard
hydrology reflex this project exists to refuse (protected decision, plan-revision-1.md).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy import ndimage

#: Anything beyond this magnitude is a float-max style nodata sentinel, whatever the metadata says.
_ABSURD_M = 1.0e6


@dataclass(frozen=True)
class VoidFillResult:
    z: np.ndarray  # float64, every cell valid
    #: Fraction of cells that were valid BEFORE filling — the manifest's coverageFraction.
    coverage: float
    filled_cells: int


def fill_voids(z: np.ma.MaskedArray) -> VoidFillResult:
    invalid = np.ma.getmaskarray(z) | ~np.isfinite(z.data) | (np.abs(z.data) > _ABSURD_M)
    total = z.size
    coverage = float((total - invalid.sum()) / total)

    if coverage == 0.0:
        raise ValueError("no valid elevation anywhere in the window — wrong tile or wrong bbox?")
    if not invalid.any():
        return VoidFillResult(z=np.asarray(z.data, dtype=np.float64), coverage=1.0, filled_cells=0)

    # Nearest-valid-cell fill: EDT hands back, per invalid cell, the index of its nearest valid one.
    indices = ndimage.distance_transform_edt(invalid, return_distances=False, return_indices=True)
    filled = np.asarray(z.data, dtype=np.float64)[tuple(indices)]
    return VoidFillResult(z=filled, coverage=coverage, filled_cells=int(invalid.sum()))
