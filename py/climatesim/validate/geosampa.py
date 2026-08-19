"""GeoSampa flood references as context for a deliberately simplified flood simulation.

The official layers and the simulator answer different questions: FCTH includes rivers and urban
drainage, while this model is an undrained pluvial upper bound. This module therefore reports
overlap, point lift, and depth association without turning any of them into a pass/fail threshold.
The 1 km interior cut also keeps the solver's closed boundary condition out of every statistic.
"""

from __future__ import annotations

import base64
import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from math import ceil, floor
from pathlib import Path
from time import sleep as _sleep
from typing import Any

import geopandas as gpd
import httpx
import numpy as np
from rasterio.features import rasterize
from rasterio.transform import from_origin
from scipy.stats import spearmanr
from shapely.geometry import shape

WFS_URL = "http://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs"

_PAGE_SIZE = 10_000
_THRESHOLDS_M = (0.1, 0.4)
_MANCHA_LAYER = "mancha_inundacao_25"
_POINTS_LAYER = "risco_ocorrencia_alagamento"


@dataclass(frozen=True)
class SimGrid:
    hmax: np.ndarray
    dx: float
    west: float
    north: float


class _SourceRaster(np.ndarray):
    """An ndarray carrying source provenance through the required two-array raster interface."""

    source_count: int
    fetched_at: str


def load_sim(frames_path: Path) -> SimGrid:
    """Load the display-grid peak depth from a SnapshotExporter frames JSON."""
    payload = json.loads(frames_path.read_text())
    meta = payload["meta"]
    if "westEdgeM" not in meta or "northEdgeM" not in meta:
        raise ValueError(
            "this frames export predates georeferenced metadata; regenerate it with "
            "`just sim <bundle> --export <bundle>.frames.json --pois "
            "tools/pois/sao-paulo.json` (or the equivalent `node bench/sim.ts ... --export ...` "
            "invocation)"
        )

    terrain = payload["terrain"]
    ny, nx = int(terrain["h"]), int(terrain["w"])
    depth_step = np.float32(meta["depthStepM"])
    hmax = np.zeros((ny, nx), dtype=np.float32)
    frames = payload["frames"]
    if not frames:
        raise ValueError(f"frames export {frames_path} contains no frames")

    for index, frame in enumerate(frames):
        raw = base64.b64decode(frame["h"], validate=True)
        values = np.frombuffer(raw, dtype=np.uint8)
        if values.size != nx * ny:
            raise ValueError(
                f"frame {index} has {values.size} depth samples; expected {nx * ny} for {nx}x{ny}"
            )
        depth = values.reshape(ny, nx).astype(np.float32) * depth_step
        np.maximum(hmax, depth, out=hmax)

    return SimGrid(
        hmax=hmax,
        dx=float(terrain["dxM"]),
        west=float(meta["westEdgeM"]),
        north=float(meta["northEdgeM"]),
    )


def fetch_wfs_layer(
    layer: str,
    bbox: tuple[float, float, float, float],
    cache_dir: Path,
    refresh: bool = False,
    properties: list[str] | None = None,
) -> gpd.GeoDataFrame:
    """Fetch one stable-paged WFS layer, caching the assembled result as GeoParquet."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    bbox_hash = hashlib.sha256(repr(bbox).encode()).hexdigest()[:8]
    cache_path = cache_dir / f"{layer}_{bbox_hash}.parquet"
    if cache_path.exists() and not refresh:
        cached = gpd.read_parquet(cache_path)
        cached.attrs["layer"] = layer
        cached.attrs["fetchedAt"] = cached.attrs.get(
            "fetchedAt", datetime.fromtimestamp(cache_path.stat().st_mtime, UTC).isoformat()
        )
        return cached

    # Pages checkpoint to disk as they arrive: a 385k-feature fetch takes minutes, and a single
    # transient DNS blip must not restart it from zero. sortBy makes page N identical across
    # attempts, so resuming at the first missing page is sound.
    pages_dir = cache_dir / f"{layer}_{bbox_hash}.pages"
    pages_dir.mkdir(exist_ok=True)
    all_features: list[dict[str, Any]] = []
    for page_path in sorted(pages_dir.glob("p*.json")):
        all_features.extend(json.loads(page_path.read_text()))
    page_number = len(list(pages_dir.glob("p*.json")))
    start_index = page_number * _PAGE_SIZE
    if page_number:
        print(f"  {layer}: resuming after {len(all_features):,} checkpointed features")

    bbox_param = ",".join(str(value) for value in bbox)
    bbox_param += ",urn:ogc:def:crs:EPSG::31983"

    with httpx.Client(timeout=120.0) as client:
        while True:
            params: dict[str, str | int] = {
                "service": "WFS",
                "version": "2.0.0",
                "request": "GetFeature",
                "typeNames": f"geoportal:{layer}",
                "outputFormat": "application/json",
                "srsName": "urn:ogc:def:crs:EPSG::31983",
                "bbox": bbox_param,
                "count": _PAGE_SIZE,
                "startIndex": start_index,
                # GeoServer paging is not stable without an explicit ordering key.
                "sortBy": "cd_identificador",
            }
            if properties is not None:
                params["propertyName"] = ",".join(properties)

            for attempt in range(6):
                try:
                    response = client.get(WFS_URL, params=params)
                    response.raise_for_status()
                    page = response.json()["features"]
                    break
                except httpx.HTTPError:
                    if attempt == 5:
                        raise
                    # Exponential backoff: DNS blips and 5xxs pass in seconds; instant retries
                    # burn every attempt inside the same outage.
                    _sleep(2**attempt)

            (pages_dir / f"p{page_number:04d}.json").write_text(json.dumps(page))
            all_features.extend(page)
            page_number += 1
            if page_number % 5 == 0 or len(page) < _PAGE_SIZE:
                print(f"  {layer}: {len(all_features):,} features fetched")
            if len(page) < _PAGE_SIZE:
                break
            start_index += _PAGE_SIZE

    if all_features and all_features[0].get("geometry") is None:
        raise ValueError(
            f"layer {layer!r} returned features without geometry — when using propertyName, "
            "the geometry attribute must be listed explicitly (GeoServer omits it otherwise)"
        )
    records = [feature.get("properties") or {} for feature in all_features]
    geometries = [shape(feature["geometry"]) for feature in all_features]
    result = gpd.GeoDataFrame(
        records,
        geometry=gpd.GeoSeries(geometries, crs="EPSG:31983"),
        crs="EPSG:31983",
    )
    result.attrs["layer"] = layer
    result.attrs["fetchedAt"] = datetime.now(UTC).isoformat()
    result.to_parquet(cache_path)
    for page_path in pages_dir.glob("p*.json"):
        page_path.unlink()
    pages_dir.rmdir()
    return result


def rasterize_mancha(gdf, grid: SimGrid) -> tuple[np.ndarray, np.ndarray]:
    """Burn mancha presence and deepest overlapping reference depth onto the display grid."""
    transform = from_origin(grid.west, grid.north, grid.dx, grid.dx)
    geometries = list(gdf.geometry)
    presence = rasterize(
        ((geometry, 1) for geometry in geometries),
        out_shape=grid.hmax.shape,
        transform=transform,
        fill=0,
        all_touched=True,
        dtype="uint8",
    ).astype(bool)

    depth_shapes = [
        (geometry, float(depth))
        for geometry, depth in zip(gdf.geometry, gdf["qt_profundidade_maxima"], strict=True)
    ]
    # rasterize paints later shapes over earlier ones, so ascending order leaves the deepest value.
    depth_shapes.sort(key=lambda item: item[1])
    depth = rasterize(
        depth_shapes,
        out_shape=grid.hmax.shape,
        transform=transform,
        fill=0.0,
        all_touched=True,
        dtype="float32",
    )

    fetched_at = gdf.attrs.get("fetchedAt", datetime.now(UTC).isoformat())
    presence_with_source = presence.view(_SourceRaster)
    presence_with_source.source_count = len(gdf)
    presence_with_source.fetched_at = fetched_at
    return presence_with_source, depth.astype(np.float32, copy=False)


def compare(sim: SimGrid, mancha, points) -> dict:
    """Characterise agreement between a simulation peak field and the two GeoSampa references."""
    if sim.dx <= 0:
        raise ValueError(f"display cell size must be positive, got {sim.dx}")

    presence_source, depth_source = mancha
    if presence_source.shape != sim.hmax.shape or depth_source.shape != sim.hmax.shape:
        raise ValueError("mancha rasters and simulation peak-depth grid must have the same shape")
    presence = np.asarray(presence_source, dtype=bool)
    depth = np.asarray(depth_source, dtype=np.float32)

    ny, nx = sim.hmax.shape
    margin_cells = ceil(1000 / sim.dx)
    interior = np.zeros((ny, nx), dtype=bool)
    interior[margin_cells : ny - margin_cells, margin_cells : nx - margin_cells] = True
    interior_count = int(interior.sum())
    if interior_count == 0:
        raise ValueError(
            f"display grid {nx}x{ny} has no cells beyond the {margin_cells}-cell boundary margin"
        )

    point_rows_cols: list[tuple[int, int]] = []
    excluded = 0
    for geometry in points.geometry:
        col = floor((geometry.x - sim.west) / sim.dx)
        row = floor((sim.north - geometry.y) / sim.dx)
        if margin_cells <= row < ny - margin_cells and margin_cells <= col < nx - margin_cells:
            point_rows_cols.append((row, col))
        else:
            excluded += 1

    alagamento: dict[str, Any] = {
        "eligible": len(point_rows_cols),
        "excluded": excluded,
    }
    mancha_fraction = float(np.count_nonzero(presence & interior) / interior_count)
    mancha_metrics: dict[str, Any] = {"mancha_fraction": mancha_fraction}

    for threshold in _THRESHOLDS_M:
        key = f"{threshold:.1f}"
        simulated = sim.hmax >= threshold
        hits = sum(
            _window_hit(sim.hmax, row, col, threshold) for row, col in point_rows_cols
        )
        hit_rate = _ratio(hits, len(point_rows_cols))
        null_rate = float(np.count_nonzero(simulated & interior) / interior_count)
        alagamento[key] = {
            "hits": hits,
            "hit_rate": hit_rate,
            "null_rate": null_rate,
            "lift": _ratio(hit_rate, null_rate),
        }
        mancha_metrics[key] = {
            "sim_fraction": null_rate,
            **_extent_metrics(presence, simulated, interior),
        }

    hmax_interior = sim.hmax[interior]
    theta_star = float(np.quantile(hmax_interior, 1 - mancha_fraction))
    matched_simulated = sim.hmax >= theta_star
    theta_star_metrics = {
        "value": theta_star,
        "sim_fraction": float(np.count_nonzero(matched_simulated & interior) / interior_count),
        **_extent_metrics(presence, matched_simulated, interior),
    }

    depth_cells = interior & presence & (sim.hmax >= 0.1)
    n_depth_cells = int(depth_cells.sum())
    rho: float | None = None
    if n_depth_cells >= 2:
        statistic = float(spearmanr(sim.hmax[depth_cells], depth[depth_cells]).statistic)
        if np.isfinite(statistic):
            rho = statistic

    fetched_at = datetime.now(UTC).isoformat()
    metrics = {
        "interior": {"margin_cells": margin_cells, "cell_count": interior_count},
        "fetched": {
            _MANCHA_LAYER: {
                "count": int(getattr(presence_source, "source_count", 0)),
                "fetchedAt": getattr(presence_source, "fetched_at", fetched_at),
            },
            _POINTS_LAYER: {
                "count": len(points),
                "fetchedAt": points.attrs.get("fetchedAt", fetched_at),
            },
        },
        "alagamento": alagamento,
        "mancha": mancha_metrics,
        "theta_star": theta_star_metrics,
        "depth_association": {"rho": rho, "n_cells": n_depth_cells},
    }
    return metrics


def render_report(metrics: dict) -> str:
    """Render the comparison metrics without terminal-specific colour codes."""
    alagamento = metrics["alagamento"]
    mancha = metrics["mancha"]
    theta_star = metrics["theta_star"]
    depth = metrics["depth_association"]

    lines = [
        "ALAGAMENTO POINTS",
        f"eligible  {alagamento['eligible']:>8d}",
        f"excluded  {alagamento['excluded']:>8d}",
        "threshold    hit rate   null rate       lift",
    ]
    for key in ("0.1", "0.4"):
        row = alagamento[key]
        lines.append(
            f"{key + ' m':<12}{_format_rate(row['hit_rate']):>9}"
            f"{_format_rate(row['null_rate']):>12}{_format_lift(row['lift']):>11}"
        )

    lines.extend(
        [
            "",
            "MANCHA TR-25 EXTENT",
            f"mancha fraction   {_format_rate(mancha['mancha_fraction'])}",
            f"sim >= 0.1 m      {_format_rate(mancha['0.1']['sim_fraction'])}",
            f"sim >= 0.4 m      {_format_rate(mancha['0.4']['sim_fraction'])}",
            "threshold       recall   precision        csi",
        ]
    )
    for key in ("0.1", "0.4"):
        row = mancha[key]
        lines.append(
            f"{key + ' m':<15}{_format_rate(row['recall']):>8}"
            f"{_format_rate(row['precision']):>12}{_format_rate(row['csi']):>11}"
        )
    lines.append(
        f"theta*={theta_star['value']:.3f} m"
        f"{_format_rate(theta_star['recall']):>8}"
        f"{_format_rate(theta_star['precision']):>12}"
        f"{_format_rate(theta_star['csi']):>11}"
    )

    lines.extend(
        [
            "",
            "DEPTH ASSOCIATION",
            f"rho      {_format_number(depth['rho'])}",
            f"n_cells  {depth['n_cells']}",
            "",
            "Characterisation, not a gate: the reference (FCTH) models rivers and drainage; "
            "this run is a pluvial upper bound with closed boundaries, no drainage, no "
            "infiltration.",
            "High recall along river valleys is partly the wrong mechanism: closed boundaries "
            "make the sim collect the whole catchment where the fluvial model floods.",
            "all_touched rasterisation inflates mancha extent at 40 m (any sub-cell polygon "
            "claims the whole cell) — read precision with that in mind.",
            "Spearman rho is directional only; ties dominate (banded sim depths, per-polygon "
            "reference depths).",
        ]
    )
    return "\n".join(lines)


def _window_hit(hmax: np.ndarray, row: int, col: int, threshold: float) -> bool:
    row_start = max(0, row - 1)
    row_stop = min(hmax.shape[0], row + 2)
    col_start = max(0, col - 1)
    col_stop = min(hmax.shape[1], col + 2)
    return bool((hmax[row_start:row_stop, col_start:col_stop] >= threshold).any())


def _extent_metrics(presence: np.ndarray, simulated: np.ndarray, interior: np.ndarray) -> dict:
    tp = int(np.count_nonzero(interior & presence & simulated))
    fp = int(np.count_nonzero(interior & ~presence & simulated))
    fn = int(np.count_nonzero(interior & presence & ~simulated))
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "recall": _ratio(tp, tp + fn),
        "precision": _ratio(tp, tp + fp),
        "csi": _ratio(tp, tp + fp + fn),
    }


def _ratio(numerator: float | None, denominator: float) -> float | None:
    return float(numerator / denominator) if numerator is not None and denominator else None


def _format_rate(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.2%}"


def _format_lift(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.2f}x"


def _format_number(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.3f}"
