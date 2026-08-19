"""The bundle grid: a north-up, row-major, square-cell raster frame in a projected CRS.

Origin convention (normative, csb spec): row 0 is northmost, `yAxis: "down"`; the manifest's
`originX/originY` are the CENTRE of cell (0,0). Internally the grid also knows its outer edges,
because raster windows and affine transforms work in edge coordinates.

Snapping puts every cell edge on a multiple of dx in the projected CRS, so two bundles over
overlapping areas at the same dx land on the same lattice and can be diffed cell-for-cell.
"""

from __future__ import annotations

from dataclasses import dataclass
from math import ceil, floor

from affine import Affine

#: One device-side field at 4096^2 is 64 MiB, the ceiling the solver's buffer budget is planned
#: around (packages/solver/src/gpu/buffers.ts). Larger grids die at the WebGPU default limits.
MAX_SIDE = 4096
MIN_SIDE = 16


@dataclass(frozen=True)
class GridSpec:
    nx: int
    ny: int
    dx: float
    #: Outer WEST edge of column 0 and outer NORTH edge of row 0, projected.
    west: float
    north: float

    @property
    def origin_x(self) -> float:
        """Projected x of the centre of cell (0,0) — the manifest's originX."""
        return self.west + self.dx / 2

    @property
    def origin_y(self) -> float:
        return self.north - self.dx / 2

    @property
    def east(self) -> float:
        return self.west + self.nx * self.dx

    @property
    def south(self) -> float:
        return self.north - self.ny * self.dx

    @property
    def transform(self) -> Affine:
        """North-up affine, the shape rasterio expects for a yAxis-down array."""
        return Affine(self.dx, 0.0, self.west, 0.0, -self.dx, self.north)

    @property
    def shape(self) -> tuple[int, int]:
        return (self.ny, self.nx)


def plan_grid(bounds: tuple[float, float, float, float], dx: float) -> GridSpec:
    """Snap a projected (minx, miny, maxx, maxy) envelope outward onto the dx lattice."""
    if dx <= 0:
        raise ValueError(f"dx must be positive, got {dx}")
    minx, miny, maxx, maxy = bounds
    if not (minx < maxx and miny < maxy):
        raise ValueError(f"degenerate projected bounds: {bounds}")

    west = floor(minx / dx) * dx
    north = ceil(maxy / dx) * dx
    nx = ceil((maxx - west) / dx)
    ny = ceil((north - miny) / dx)

    for side, name in ((nx, "nx"), (ny, "ny")):
        if side < MIN_SIDE:
            raise ValueError(f"{name}={side} below the minimum of {MIN_SIDE} — widen the bbox")
        if side > MAX_SIDE:
            raise ValueError(
                f"{name}={side} exceeds {MAX_SIDE}: at dx={dx:g} m this domain outgrows the "
                f"solver's buffer budget. Shrink the bbox or coarsen dx."
            )
    return GridSpec(nx=nx, ny=ny, dx=dx, west=west, north=north)
