import pytest

from climatesim.crs import Bbox
from climatesim.sources.resolver import Refusal, fidelity_tier, resolve

SAO_PAULO = Bbox(west=-46.685, south=-23.595, east=-46.585, north=-23.503)
BERLIN = Bbox(west=13.3, south=52.45, east=13.5, north=52.55)


def test_auto_prefers_anadem_in_south_america_and_gedtm30_elsewhere():
    assert resolve(SAO_PAULO, dx=10).source.key == "anadem"
    assert resolve(BERLIN, dx=10).source.key == "gedtm30"


def test_sao_paulo_lands_on_anadem_tile_23K():
    assert "anadem_v1_23K.tif" in resolve(SAO_PAULO, dx=10).url


def test_oversample_cap_refuses_dx_below_a_third_of_native():
    with pytest.raises(Refusal, match="oversamples"):
        resolve(SAO_PAULO, dx=5)
    resolve(SAO_PAULO, dx=10)  # exactly native/3 is permitted


def test_no_tier_exists_for_coarse_grids():
    with pytest.raises(Refusal, match="tier"):
        resolve(SAO_PAULO, dx=30)


def test_fidelity_tier_is_earned_by_vertical_error_and_resolution_together():
    assert fidelity_tier(dx=2.0, built_up_rmse_m=0.2) == "full"
    assert fidelity_tier(dx=10.0, built_up_rmse_m=1.5) == "screening"
    assert fidelity_tier(dx=2.0, built_up_rmse_m=1.5) == "screening"  # sharp grid, soft data
    with pytest.raises(Refusal):
        fidelity_tier(dx=10.0, built_up_rmse_m=5.0)


def test_bbox_spanning_mgrs_zones_is_refused_for_anadem():
    straddling = Bbox(west=-48.2, south=-23.6, east=-47.8, north=-23.4)  # crosses 22K/23K
    with pytest.raises(Refusal, match="multi-tile"):
        resolve(straddling, dx=10, requested="anadem")


def test_unknown_source_is_refused_with_the_known_list():
    with pytest.raises(Refusal, match="unknown source"):
        resolve(SAO_PAULO, dx=10, requested="fabdem")  # refused for licence reasons, ADR 0009


def test_every_resolvable_source_simulates_and_is_bare_earth():
    # No DSM in the chain: GLO-30 was deleted rather than gated (plan-revision-1, decision 4).
    for bbox in (SAO_PAULO, BERLIN):
        r = resolve(bbox, dx=10)
        assert r.simulate and r.bare_earth
