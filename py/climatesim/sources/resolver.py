"""The DEM resolver: which elevation source serves a bbox, and the refusals that keep it honest.

Priority chain as data, not code (docs/adr/0009): ANADEM for South America, GEDTM30 for the rest of
the world. Copernicus GLO-30 is deliberately ABSENT — GEDTM30 is derived from it, so GLO-30 adds no
coverage, and removing it removes the only path by which this product would route water over a roof
(docs/design/plan-revision-1.md, decision 4).

Three predicates gate every resolution, each refusing with a reason rather than degrading silently:

1. Oversample cap, hard refuse: dx >= native/3. A 30 m source refuses any dx under 10 m. The 3x
   ratio is the one plan.md chose for M1, not a new number.
2. Product type, hard refuse: a raw DSM cannot be simulated at all (`capabilities.simulate` false).
   No source in the chain is a DSM today; the predicate exists so adding one cannot forget it.
3. Fidelity tier from VERTICAL ERROR, not resolution: full requires builtUpRmse <= 0.30 m and
   dx <= 2 m; screening requires <= 3.5 m and dx <= 10 m; anything else is refused. Screening means
   the qualitative ankle/knee/waist legend only.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from climatesim.crs import Bbox


class Refusal(Exception):
    """A resolution the pipeline declines to perform, with the reason stated."""


@dataclass(frozen=True)
class DemSource:
    key: str
    title: str
    #: 'dtm' | 'dsm' | 'dsm-corrected'. Correctness axis, distinct from resolution (ADR 0009).
    dem_type: str
    native_res_m: float
    #: Vertical error in built-up areas, metres. Per-source constant; normative in the manifest.
    built_up_rmse_m: float
    attribution: tuple[str, ...]


ANADEM = DemSource(
    key="anadem",
    title="ANADEM v1 30 m bare-earth model, South America",
    dem_type="dsm-corrected",  # machine-learned bare-earth correction of Copernicus GLO-30
    native_res_m=30.0,
    built_up_rmse_m=1.5,  # mean bias vs reference, ADR 0009 (GLO-30 scores 9.6 m in the same test)
    attribution=(
        "ANADEM — A Digital Terrain Model for South America, Laipelt et al., "
        "Remote Sensing 2024, 16(13), 2321. Distributed via SNIRH (Agencia Nacional de Aguas).",
    ),
)

GEDTM30 = DemSource(
    key="gedtm30",
    title="GEDTM30 v1.2 30 m bare-earth model, global",
    dem_type="dsm-corrected",
    native_res_m=30.0,
    built_up_rmse_m=3.03,  # built-up RMSE from the product's own validation
    attribution=(
        "GEDTM30 — Global Ensemble Digital Terrain Model 30 m, OpenGeoHub / OpenLandMap, "
        "CC-BY-4.0, DOI 10.5281/zenodo.14900181.",
    ),
)

SOURCES: dict[str, DemSource] = {s.key: s for s in (ANADEM, GEDTM30)}

_GEDTM30_URL = (
    "https://s3.opengeohub.org/global/dtm/v1.2/"
    "gedtm_rf_m_30m_s_20060101_20151231_go_epsg.4326.3855_v1.2.tif"
)
_ANADEM_URL = "https://metadados.snirh.gov.br/files/anadem_v1_tiles/anadem_v1_{tile}.tif"

#: ANADEM publishes South America only. Generous envelope; a miss inside it fails at fetch time
#: with the tile name in the error, which is a better message than a silent fall-through.
_SOUTH_AMERICA = Bbox(west=-82.0, south=-56.0, east=-34.0, north=13.0)

#: MGRS latitude bands, 8 degrees each from 80S, skipping I and O.
_LAT_BANDS = "CDEFGHJKLMNPQRSTUVWX"


@dataclass(frozen=True)
class Resolution:
    source: DemSource
    url: str
    warnings: tuple[str, ...] = field(default=())

    @property
    def simulate(self) -> bool:
        # Predicate 2. A raw DSM renders but never simulates: roofs-as-lakes are perfectly
        # subcritical and mass-conserving, so no runtime gate downstream can catch them.
        return self.source.dem_type != "dsm"

    @property
    def bare_earth(self) -> bool:
        return self.source.dem_type in ("dtm", "dsm-corrected")


def fidelity_tier(dx: float, built_up_rmse_m: float) -> str:
    """Predicate 3 — the tier is earned by vertical error AND resolution together."""
    if built_up_rmse_m <= 0.30 and dx <= 2.0:
        return "full"
    if built_up_rmse_m <= 3.5 and dx <= 10.0:
        return "screening"
    raise Refusal(
        f"no honest fidelity tier for dx={dx:g} m with built-up RMSE {built_up_rmse_m:g} m: "
        "full needs <= 0.30 m and dx <= 2, screening needs <= 3.5 m and dx <= 10. "
        "Refusing beats shipping a depth map the source cannot support."
    )


def resolve(bbox: Bbox, dx: float, requested: str = "auto") -> Resolution:
    if requested == "auto":
        source = ANADEM if _covers(_SOUTH_AMERICA, bbox) else GEDTM30
    elif requested in SOURCES:
        source = SOURCES[requested]
    else:
        raise Refusal(f"unknown source {requested!r}; known: {', '.join(sorted(SOURCES))}, auto")

    # Predicate 1: the oversample cap.
    min_dx = source.native_res_m / 3
    if dx < min_dx:
        raise Refusal(
            f"dx={dx:g} m oversamples {source.key} (native {source.native_res_m:g} m); the "
            f"honest minimum is {min_dx:g} m. Interpolated terrain would claim detail the "
            "source does not have."
        )
    fidelity_tier(dx, source.built_up_rmse_m)  # refuses now rather than at manifest time

    url = _anadem_tile_url(bbox) if source.key == "anadem" else _GEDTM30_URL
    return Resolution(source=source, url=url)


def _covers(outer: Bbox, inner: Bbox) -> bool:
    return (
        outer.west <= inner.west
        and outer.east >= inner.east
        and outer.south <= inner.south
        and outer.north >= inner.north
    )


def _anadem_tile_url(bbox: Bbox) -> str:
    tiles = {
        _mgrs_grid_zone(lon, lat)
        for lon, lat in (
            (bbox.west, bbox.south),
            (bbox.west, bbox.north),
            (bbox.east, bbox.south),
            (bbox.east, bbox.north),
        )
    }
    if len(tiles) > 1:
        raise Refusal(
            f"bbox spans ANADEM tiles {sorted(tiles)}; multi-tile stitching is not built yet. "
            "Shrink the bbox to one MGRS grid zone, or use --source gedtm30."
        )
    return _ANADEM_URL.format(tile=tiles.pop())


def _mgrs_grid_zone(lon: float, lat: float) -> str:
    zone = int((lon + 180) // 6) + 1
    band = _LAT_BANDS[int((lat + 80) // 8)]
    return f"{zone}{band}"
