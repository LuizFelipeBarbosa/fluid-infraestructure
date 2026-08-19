"""The prepare pipeline: bbox -> a validated .csb bundle directory.

One straight line — resolve, project, fetch, warp, fill, quantise, write — with each stage in its
own module and this file owning only the order and the bookkeeping. The M1b exit criterion is that
this completes for Sao Paulo in under 60 seconds with no API key.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from math import floor
from pathlib import Path
from time import perf_counter
from typing import Any

import numpy as np
from pyproj import Transformer

from climatesim.bundle.manifest import build_manifest, quantise
from climatesim.bundle.writer import write_bundle
from climatesim.condition.voidfill import fill_voids
from climatesim.crs import Bbox, select_projected_crs
from climatesim.grid import plan_grid
from climatesim.raster import vertical_datum
from climatesim.raster.warp import warp_continuous
from climatesim.sources import cog, synthetic
from climatesim.sources.resolver import Refusal, Resolution, fidelity_tier, resolve

#: Named study areas, lon/lat. sao-paulo is the M1 slice: central Sao Paulo including the Tiete
#: floodplain, the Anhangabau valley and the lower Tamanduatei — the city's chronic flood spots.
#: sao-paulo-city is the urbanised municipality, sized to the solver's 4096^2 budget at dx=10 —
#: it reaches Jaragua in the northwest to Interlagos in the south, Itaquera in the east; the
#: rural far south (Parelheiros/Marsilac) and far-east Cidade Tiradentes fall outside.
PRESETS: dict[str, Bbox] = {
    "sao-paulo": Bbox(west=-46.685, south=-23.595, east=-46.585, north=-23.503),
    "sao-paulo-city": Bbox(west=-46.795, south=-23.713, east=-46.405, north=-23.355),
    "sao-paulo-aricanduva": Bbox(west=-46.582, south=-23.612, east=-46.482, north=-23.520),
}

#: Below this the window is more invention than measurement, and refusing beats interpolating a
#: quarter of a city out of thin air.
_MIN_COVERAGE = 0.9


@dataclass(frozen=True)
class PrepareRequest:
    bbox: Bbox
    dx: float
    source: str  # resolver key, 'auto', or 'synthetic'
    out_dir: Path
    name: str
    force: bool = False


def prepare(req: PrepareRequest, log=lambda msg: None) -> Path:
    t0 = perf_counter()
    stage = _stage_logger(log, t0)

    grid_crs = select_projected_crs(req.bbox)
    to_projected = Transformer.from_crs("EPSG:4326", grid_crs.crs, always_xy=True)
    bounds = to_projected.transform_bounds(*_as_wsen(req.bbox))
    grid = plan_grid(bounds, req.dx)
    stage(
        f"grid: {grid.nx}x{grid.ny} @ {req.dx:g} m in EPSG:{grid_crs.epsg} "
        f"(scale error <= {grid_crs.max_scale_error_ppm} ppm)"
    )

    warnings: list[str] = [
        "The domain is a rectangular clip; runoff entering from outside the window is not "
        "modelled, and depths near the boundary under-predict where the upstream catchment "
        "is truncated."
    ]

    if req.source == "synthetic":
        resolution = _synthetic_resolution()
        warped = synthetic.build(grid)
        warnings.append("Synthetic terrain — a test surface, not a place.")
        stage("synthetic terrain built")
    else:
        resolution = resolve(req.bbox, req.dx, req.source)
        stage(f"resolved to {resolution.source.key}: {resolution.url}")
        raster = cog.read_window(resolution.url, bounds, grid_crs.crs)
        stage(f"fetched {raster.data.shape[1]}x{raster.data.shape[0]} source window")
        warped = warp_continuous(raster, grid, grid_crs.crs)
        stage("warped onto the bundle grid")

    filled = fill_voids(warped)
    if filled.coverage < _MIN_COVERAGE:
        raise Refusal(
            f"only {filled.coverage:.1%} of the window has valid elevation — this bbox is mostly "
            "outside the source's coverage, and a bundle built from it would be mostly invention."
        )
    if filled.coverage < 1.0:
        warnings.append(
            f"{filled.filled_cells} void cells ({1 - filled.coverage:.2%}) filled from their "
            "nearest valid neighbour."
        )
    stage(f"voids filled (coverage {filled.coverage:.4f})")

    datum_offset = float(floor(filled.z.min()))
    z, quant_bits = quantise(filled.z - datum_offset)
    stage(f"quantised to 2^-{quant_bits} m over datum offset {datum_offset:g} m")

    datum = vertical_datum.lookup(resolution.source.key)
    manifest = build_manifest(
        grid={
            "nx": grid.nx,
            "ny": grid.ny,
            "dx": grid.dx,
            "dy": grid.dx,
            "originX": grid.origin_x,
            "originY": grid.origin_y,
            "yAxis": "down",
            "crs": {
                "epsg": grid_crs.epsg,
                "wkt2": grid_crs.wkt2,
                "selectedBy": grid_crs.selected_by,
                "maxScaleErrorPpm": grid_crs.max_scale_error_ppm,
            },
            "verticalDatum": {
                "epsg": datum.epsg,
                "confidence": datum.confidence,
                "note": datum.note,
            },
            "datumOffsetM": datum_offset,
            "zQuantBits": quant_bits,
        },
        layers=[],  # filled by the writer, which owns the payload hash
        quality={
            "demSource": resolution.source.key,
            "demType": resolution.source.dem_type,
            "demBuiltUpRmseM": resolution.source.built_up_rmse_m,
            "coverageFraction": round(filled.coverage, 6),
            "warnings": warnings,
        },
        capabilities={
            "simulate": resolution.simulate,
            "bareEarth": resolution.bare_earth,
            "fidelityTier": fidelity_tier(req.dx, resolution.source.built_up_rmse_m),
        },
        attribution=list(resolution.source.attribution),
    )

    provenance: dict[str, Any] = {
        "source": {
            "key": resolution.source.key,
            "title": resolution.source.title,
            "url": resolution.url,
            "fetchedAt": datetime.now(UTC).isoformat(timespec="seconds"),
        },
        "request": {
            "bbox": _as_wsen(req.bbox),
            "dx": req.dx,
            "tool": "csim prepare",
        },
        "attribution": list(resolution.source.attribution),
    }

    bundle_dir = write_bundle(
        req.out_dir / f"{req.name}.csb", manifest, z, provenance, force=req.force
    )
    stage(f"wrote {bundle_dir} ({perf_counter() - t0:.1f} s total)")
    return bundle_dir


def _synthetic_resolution() -> Resolution:
    from climatesim.sources.resolver import DemSource

    return Resolution(
        source=DemSource(
            key="synthetic",
            title="Synthetic tier-0 bowl terrain",
            dem_type="dtm",
            native_res_m=0.0,
            built_up_rmse_m=0.0,
            attribution=("Synthetic terrain generated by csim; no external data.",),
        ),
        url="synthetic://tier0-bowl",
    )


def _as_wsen(bbox: Bbox) -> tuple[float, float, float, float]:
    return (bbox.west, bbox.south, bbox.east, bbox.north)


def _stage_logger(log, t0: float):
    def stage(msg: str) -> None:
        log(f"[{perf_counter() - t0:5.1f}s] {msg}")

    return stage
