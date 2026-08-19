"""Reprojection onto the bundle grid.

There is deliberately no generic `warp()` here and no `warp_categorical` yet. Continuous fields
(elevation) and categorical fields (land cover, soil group) must never share a resampling path —
bilinear interpolation between category codes 30 and 50 yields the meaningless 40 — and the
invariant is enforced by the ABSENCE of the function rather than by an argument someone can
default. `warp_categorical` appears when a categorical layer has a consumer, and not before.
"""

from __future__ import annotations

import numpy as np
from rasterio.crs import CRS
from rasterio.warp import Resampling, reproject

from climatesim.grid import GridSpec
from climatesim.sources.cog import SourceRaster

#: Sentinel for the destination grid; swapped for a mask before anything numerical happens.
_NODATA = np.float64(np.nan)


def warp_continuous(src: SourceRaster, grid: GridSpec, dst_crs: CRS) -> np.ma.MaskedArray:
    """Bilinear reprojection of a continuous field onto the bundle grid, mask preserved."""
    dst = np.full(grid.shape, _NODATA, dtype=np.float64)
    reproject(
        source=src.data.filled(np.nan).astype(np.float64),
        destination=dst,
        src_transform=src.transform,
        src_crs=src.crs,
        src_nodata=np.nan,
        dst_transform=grid.transform,
        dst_crs=dst_crs,
        dst_nodata=_NODATA,
        resampling=Resampling.bilinear,
    )
    return np.ma.masked_invalid(dst)
