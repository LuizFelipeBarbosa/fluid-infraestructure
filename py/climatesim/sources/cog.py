"""Windowed reads from remote Cloud-Optimised GeoTIFFs via GDAL's /vsicurl.

The whole pipeline depends on never downloading a whole tile — ANADEM's Sao Paulo tile is 2 GB and
a 1024^2 bundle needs well under a megabyte of it. `csim probe` verifies the range-request support
this relies on; run it before blaming this module for a hung fetch.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import rasterio
from affine import Affine
from rasterio.crs import CRS
from rasterio.warp import transform_bounds
from rasterio.windows import transform as window_transform

from climatesim.raster.window import window_for_bounds

#: EMPTY_DIR stops GDAL listing the remote "directory" (an extra request that some hosts 403);
#: the extension allow-list stops it probing for sidecar files that do not exist.
_GDAL_ENV = {
    "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
    "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif",
    "GDAL_HTTP_MAX_RETRY": "3",
    "GDAL_HTTP_RETRY_DELAY": "1",
    "GDAL_HTTP_MERGE_CONSECUTIVE_RANGES": "YES",
}


@dataclass(frozen=True)
class SourceRaster:
    """One windowed read: data still in the SOURCE grid, mask marking nodata."""

    data: np.ma.MaskedArray
    transform: Affine
    crs: CRS
    url: str
    #: Source pixel size in the SOURCE CRS's units — degrees for a geographic raster, so this is
    #: provenance, not a resolution claim; the resolver owns the metric native resolution.
    pixel_size: tuple[float, float]


def read_window(
    url: str,
    bounds: tuple[float, float, float, float],
    bounds_crs: CRS,
) -> SourceRaster:
    """Read the slice of `url` covering `bounds` (given in `bounds_crs`)."""
    with rasterio.Env(**_GDAL_ENV), rasterio.open(f"/vsicurl/{url}") as src:
        src_bounds = transform_bounds(bounds_crs, src.crs, *bounds, densify_pts=21)
        window = window_for_bounds(src.transform, src_bounds)
        data = src.read(1, window=window, boundless=True, masked=True)
        return SourceRaster(
            data=data,
            transform=window_transform(window, src.transform),
            crs=src.crs,
            url=url,
            pixel_size=(abs(src.transform.a), abs(src.transform.e)),
        )
