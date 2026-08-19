"""Projected CRS selection for a bundle grid.

The solver works on a metric grid, so every bundle needs a projected CRS. UTM is chosen by lookup
against pyproj's database rather than by arithmetic on zone numbers — the arithmetic is easy to get
wrong at zone boundaries and in the Norway/Svalbard exceptions, and the database already knows.

SIRGAS 2000 is preferred where it applies (Brazil's official datum, and what ANADEM and GeoSampa
ship in); WGS 84 covers everywhere else. The two agree to well under a metre, so this is metadata
correctness rather than a positional question — but the manifest records which was chosen and how.
"""

from __future__ import annotations

from dataclasses import dataclass

from pyproj import CRS, Proj
from pyproj.aoi import AreaOfInterest
from pyproj.database import query_utm_crs_info


@dataclass(frozen=True)
class Bbox:
    """Geographic bounding box, EPSG:4326 lon/lat degrees."""

    west: float
    south: float
    east: float
    north: float

    def __post_init__(self) -> None:
        if not (self.west < self.east and self.south < self.north):
            raise ValueError(f"degenerate bbox: {self}")
        if abs(self.south) > 84 or abs(self.north) > 84:
            raise ValueError("UTM does not cover latitudes beyond 84 degrees")

    @property
    def centre(self) -> tuple[float, float]:
        return ((self.west + self.east) / 2, (self.south + self.north) / 2)


@dataclass(frozen=True)
class GridCrs:
    epsg: int
    wkt2: str
    selected_by: str
    #: Worst UTM scale distortion over the bbox, in parts per million. Recorded so a future
    #: "why is the area off by 0.04%" question has its answer in the manifest.
    max_scale_error_ppm: int

    @property
    def crs(self) -> CRS:
        return CRS.from_epsg(self.epsg)


def select_projected_crs(bbox: Bbox) -> GridCrs:
    """Pick the UTM CRS for a bbox: SIRGAS 2000 where available, WGS 84 otherwise."""
    aoi = AreaOfInterest(
        west_lon_degree=bbox.west,
        south_lat_degree=bbox.south,
        east_lon_degree=bbox.east,
        north_lat_degree=bbox.north,
    )

    for datum in ("SIRGAS 2000", "WGS 84"):
        infos = query_utm_crs_info(datum_name=datum, area_of_interest=aoi)
        if not infos:
            continue
        # A bbox near a zone boundary matches two zones; take the one containing the centre.
        lon_c, _ = bbox.centre
        zone = int((lon_c + 180) // 6) + 1
        info = next((i for i in infos if f"zone {zone}" in i.name), infos[0])
        crs = CRS.from_authority(info.auth_name, info.code)
        return GridCrs(
            epsg=int(info.code),
            wkt2=crs.to_wkt("WKT2_2019"),
            selected_by="pyproj.query_utm_crs_info",
            max_scale_error_ppm=_max_scale_error_ppm(crs, bbox),
        )

    raise ValueError(f"no UTM CRS found covering {bbox}")


def _max_scale_error_ppm(crs: CRS, bbox: Bbox) -> int:
    proj = Proj(crs)
    corners = [
        (bbox.west, bbox.south),
        (bbox.west, bbox.north),
        (bbox.east, bbox.south),
        (bbox.east, bbox.north),
        bbox.centre,
    ]
    worst = max(abs(proj.get_factors(lon, lat).meridional_scale - 1) for lon, lat in corners)
    return round(worst * 1e6)
