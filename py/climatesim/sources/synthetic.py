"""Synthetic terrain: the tier-0 bowl, generated in the pipeline instead of fetched.

Exists for two reasons: `csim prepare --source synthetic` exercises every stage of the pipeline
with the network unplugged, and the committed fixture bundle is built from it. The surface mirrors
`bench/cases/tier0/terrain.ts` — a regional slope, two scales of bumps, and a closed bowl, because
a depression with no outlet is the feature a pluvial simulator exists to find.
"""

from __future__ import annotations

import numpy as np

from climatesim.grid import GridSpec

#: Notional absolute base elevation, metres — so the synthetic path also exercises the datum
#: subtraction rather than shipping conveniently-small numbers.
_BASE_M = 800.0


def build(grid: GridSpec) -> np.ma.MaskedArray:
    ny, nx = grid.shape
    j, i = np.mgrid[0:ny, 0:nx].astype(np.float64)

    slope = 0.01 * (i + 0.5) * grid.dx  # 1% grade, rising eastward
    bumps = 1.5 * np.sin(i / nx * np.pi * 6) * np.cos(j / ny * np.pi * 4) + 0.4 * np.sin(
        i / nx * np.pi * 23
    ) * np.sin(j / ny * np.pi * 19)

    cx, cy = (nx - 1) / 2, (ny - 1) / 2
    r = np.hypot(i - cx, j - cy) / (min(nx, ny) * 0.18)
    bowl = np.where(r < 1, -4.0 * (1 - r * r), 0.0)

    return np.ma.MaskedArray(_BASE_M + slope + bumps + bowl)
