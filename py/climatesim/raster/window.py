"""Window arithmetic: which slice of a source raster a projected envelope needs.

Pure affine math, no IO — so the off-by-one and off-by-half-a-pixel class of bug is testable
without a network or a 2 GB tile.
"""

from __future__ import annotations

from math import ceil, floor

from affine import Affine
from rasterio.windows import Window


def window_for_bounds(
    src_transform: Affine,
    bounds: tuple[float, float, float, float],
    pad_pixels: int = 4,
) -> Window:
    """The pixel window of a north-up source raster covering `bounds` in the source CRS.

    Snapped outward to whole pixels and padded so a downstream continuous resampling kernel never
    reads past the requested data. May extend beyond the raster; read it boundless.
    """
    if src_transform.e >= 0 or src_transform.b != 0 or src_transform.d != 0:
        raise ValueError(f"expected a north-up, unrotated source transform, got {src_transform!r}")

    minx, miny, maxx, maxy = bounds
    inv = ~src_transform
    col0, row0 = inv * (minx, maxy)  # top-left corner
    col1, row1 = inv * (maxx, miny)  # bottom-right corner

    col_off = floor(col0) - pad_pixels
    row_off = floor(row0) - pad_pixels
    width = ceil(col1) - col_off + pad_pixels
    height = ceil(row1) - row_off + pad_pixels
    return Window(col_off, row_off, width, height)
