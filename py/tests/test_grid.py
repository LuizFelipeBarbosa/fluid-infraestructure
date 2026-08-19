import pytest

from climatesim.grid import plan_grid


def test_snaps_outward_onto_the_dx_lattice():
    grid = plan_grid((333_101.0, 7_394_003.0, 334_099.0, 7_395_007.0), dx=10.0)
    assert grid.west == 333_100.0 and grid.west % 10 == 0
    assert grid.north == 7_395_010.0 and grid.north % 10 == 0
    # The snapped grid covers the requested envelope entirely.
    assert grid.east >= 334_099.0 and grid.south <= 7_394_003.0
    assert (grid.nx, grid.ny) == (100, 101)


def test_origin_is_the_cell_centre_and_y_axis_points_down():
    grid = plan_grid((0.0, 0.0, 1000.0, 500.0), dx=10.0)
    assert grid.origin_x == grid.west + 5.0
    assert grid.origin_y == grid.north - 5.0
    # Row-major yAxis-down: advancing one row moves SOUTH in the affine transform.
    x0, y0 = grid.transform * (0.5, 0.5)
    x1, y1 = grid.transform * (0.5, 1.5)
    assert (x0, x1) == (grid.origin_x, grid.origin_x)
    assert y1 == y0 - 10.0


def test_refuses_grids_beyond_the_solver_buffer_budget():
    with pytest.raises(ValueError, match="buffer budget"):
        plan_grid((0.0, 0.0, 50_000.0, 50_000.0), dx=10.0)


def test_refuses_degenerate_windows():
    with pytest.raises(ValueError, match="below the minimum"):
        plan_grid((0.0, 0.0, 100.0, 100.0), dx=10.0)
