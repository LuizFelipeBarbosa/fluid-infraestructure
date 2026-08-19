import base64
import json

import geopandas as gpd
import numpy as np
import pytest
from shapely.geometry import Point, box

from climatesim.validate.geosampa import (
    SimGrid,
    _window_hit,
    compare,
    load_sim,
    rasterize_mancha,
)


def _grid(hmax: np.ndarray) -> SimGrid:
    return SimGrid(hmax=hmax, dx=100.0, west=0.0, north=6000.0)


def _cell_square(row: int, col: int):
    # Insets keep all_touched from claiming neighbouring cells that merely share an outer edge.
    return box(
        col * 100 + 1,
        6000 - (row + 1) * 100 + 1,
        (col + 1) * 100 - 1,
        6000 - row * 100 - 1,
    )


def _point_at(row: int, col: int) -> Point:
    return Point((col + 0.5) * 100, 6000 - (row + 0.5) * 100)


def test_compare_metrics_have_hand_computed_rates():
    hmax = np.zeros((60, 60), dtype=np.float32)
    hmax[20, 20] = 0.5
    hmax[20, 21] = 0.2
    hmax[22, 22] = 0.5
    hmax[22, 23] = 0.2
    grid = _grid(hmax)
    mancha_gdf = gpd.GeoDataFrame(
        {"qt_profundidade_maxima": [2.0, 1.0, 1.5, 0.5]},
        geometry=[
            _cell_square(20, 20),
            _cell_square(20, 21),
            _cell_square(21, 20),
            _cell_square(21, 21),
        ],
        crs="EPSG:31983",
    )
    points = gpd.GeoDataFrame(
        geometry=[_point_at(20, 20), _point_at(40, 40), _point_at(5, 5)],
        crs="EPSG:31983",
    )

    metrics = compare(grid, rasterize_mancha(mancha_gdf, grid), points)

    # The 10-cell margin leaves 40*40=1600 cells. P has four cells. At 0.1 m,
    # TP=2, FP=2, FN=2; at 0.4 m, TP=1, FP=1, FN=3. One of two eligible points hits.
    assert metrics["interior"] == {"margin_cells": 10, "cell_count": 1600}
    assert metrics["alagamento"]["eligible"] == 2
    assert metrics["alagamento"]["excluded"] == 1
    assert metrics["alagamento"]["0.1"]["hit_rate"] == pytest.approx(1 / 2)
    assert metrics["alagamento"]["0.1"]["null_rate"] == pytest.approx(4 / 1600)
    assert metrics["alagamento"]["0.1"]["lift"] == pytest.approx(200)
    assert metrics["alagamento"]["0.4"]["hit_rate"] == pytest.approx(1 / 2)
    assert metrics["alagamento"]["0.4"]["null_rate"] == pytest.approx(2 / 1600)
    assert metrics["alagamento"]["0.4"]["lift"] == pytest.approx(400)

    assert metrics["mancha"]["mancha_fraction"] == pytest.approx(4 / 1600)
    assert metrics["mancha"]["0.1"]["sim_fraction"] == pytest.approx(4 / 1600)
    assert metrics["mancha"]["0.1"]["recall"] == pytest.approx(1 / 2)
    assert metrics["mancha"]["0.1"]["precision"] == pytest.approx(1 / 2)
    assert metrics["mancha"]["0.1"]["csi"] == pytest.approx(1 / 3)
    assert metrics["mancha"]["0.4"]["sim_fraction"] == pytest.approx(2 / 1600)
    assert metrics["mancha"]["0.4"]["recall"] == pytest.approx(1 / 4)
    assert metrics["mancha"]["0.4"]["precision"] == pytest.approx(1 / 2)
    assert metrics["mancha"]["0.4"]["csi"] == pytest.approx(1 / 5)

    # NumPy's linear quantile is between sorted cells 1595 (0) and 1596 (0.2):
    # (1599 * 0.9975 - 1595) * 0.2 = 0.0005 m. It selects the same four wet cells.
    assert metrics["theta_star"]["value"] == pytest.approx(0.0005)
    assert metrics["theta_star"]["recall"] == pytest.approx(1 / 2)
    assert metrics["theta_star"]["precision"] == pytest.approx(1 / 2)
    assert metrics["theta_star"]["csi"] == pytest.approx(1 / 3)
    assert metrics["depth_association"] == {"rho": pytest.approx(1.0), "n_cells": 2}


def test_window_hit_clamps_at_edges_and_includes_diagonal_corner():
    hmax = np.zeros((5, 5), dtype=np.float32)
    hmax[0, 1] = 0.4
    assert _window_hit(hmax, 0, 0, 0.4)

    hmax.fill(0)
    hmax[3, 3] = 0.4
    assert _window_hit(hmax, 2, 2, 0.4)
    assert not _window_hit(hmax, 1, 1, 0.4)


def test_interior_margin_excludes_edge_band_and_includes_boundary_cell():
    hmax = np.zeros((60, 60), dtype=np.float32)
    hmax[9, 10] = 1.0
    hmax[10, 10] = 0.2
    grid = _grid(hmax)
    empty_mancha = gpd.GeoDataFrame(
        {"qt_profundidade_maxima": []}, geometry=[], crs="EPSG:31983"
    )
    points = gpd.GeoDataFrame(
        geometry=[_point_at(9, 10), _point_at(10, 10)], crs="EPSG:31983"
    )

    metrics = compare(grid, rasterize_mancha(empty_mancha, grid), points)

    assert metrics["alagamento"]["eligible"] == 1
    assert metrics["alagamento"]["excluded"] == 1
    assert metrics["alagamento"]["0.1"]["hit_rate"] == 1.0
    assert metrics["alagamento"]["0.1"]["null_rate"] == pytest.approx(1 / 1600)


def test_load_sim_takes_elementwise_maximum(tmp_path):
    first = np.arange(16, dtype=np.uint8).reshape(4, 4)
    second = np.flip(first, axis=1).copy()
    payload = {
        "meta": {
            "depthStepM": 0.01,
            "westEdgeM": 321000.0,
            "northEdgeM": 7400000.0,
        },
        "terrain": {"w": 4, "h": 4, "dxM": 40.0},
        "frames": [
            {"t": 0, "h": base64.b64encode(first.tobytes()).decode()},
            {"t": 60, "h": base64.b64encode(second.tobytes()).decode()},
        ],
    }
    frames_path = tmp_path / "tiny.frames.json"
    frames_path.write_text(json.dumps(payload))

    sim = load_sim(frames_path)

    expected = np.maximum(first, second).astype(np.float32) * np.float32(0.01)
    np.testing.assert_allclose(sim.hmax, expected)
    assert sim.hmax.dtype == np.float32
    assert sim.dx == 40.0
    assert sim.west == 321000.0
    assert sim.north == 7400000.0


def test_load_sim_rejects_exports_without_georeferencing(tmp_path):
    frames_path = tmp_path / "old.frames.json"
    frames_path.write_text(
        json.dumps(
            {
                "meta": {"depthStepM": 0.01, "northEdgeM": 7400000.0},
                "terrain": {"w": 1, "h": 1, "dxM": 40.0},
                "frames": [{"t": 0, "h": base64.b64encode(b"\x00").decode()}],
            }
        )
    )

    with pytest.raises(ValueError, match=r"predates georeferenced metadata.*regenerate"):
        load_sim(frames_path)
