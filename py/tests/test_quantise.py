"""The quantisation contract: every z, every water surface over it, and every difference between
them must be exact in fp32. This is the property the lake-at-rest gate stands on
(bench/cases/tier0/terrain.ts), asserted here at the point where real DEMs enter."""

import numpy as np

from climatesim.bundle.manifest import quantise


def _sao_paulo_like_relief(rng):
    # 650-1100 m absolute, datum-removed to 0-450 m — more relief than the city actually has.
    return rng.uniform(0.0, 450.0, size=4096)


def test_every_sample_is_an_exact_multiple_of_the_quantum():
    z, bits = quantise(_sao_paulo_like_relief(np.random.default_rng(7)))
    scaled = z.astype(np.float64) * 2.0**bits
    assert (scaled == np.round(scaled)).all()
    assert (np.abs(scaled) < 2.0**24).all()


def test_the_f32_cast_is_lossless():
    z64_before_cast, bits = quantise(_sao_paulo_like_relief(np.random.default_rng(11)))
    # Casting back up and re-quantising changes nothing: no information lived below f32.
    roundtrip, bits2 = quantise(z64_before_cast.astype(np.float64))
    assert bits2 == bits
    assert (roundtrip == z64_before_cast).all()


def test_fp32_differences_are_exact():
    z, bits = quantise(_sao_paulo_like_relief(np.random.default_rng(13)))
    a, b = z[:-1], z[1:]
    diff32 = (a - b).astype(np.float64)  # numpy f32 subtraction, rounded like the GPU's
    diff_exact = a.astype(np.float64) - b.astype(np.float64)
    assert (diff32 == diff_exact).all()


def test_water_surface_minus_bed_is_exact():
    z, bits = quantise(_sao_paulo_like_relief(np.random.default_rng(17)))
    quantum = np.float32(2.0**-bits)
    surface = np.float32(np.round(float(z.max() + 1.5) / quantum) * quantum)
    depth32 = (surface - z).astype(np.float64)
    depth_exact = float(surface) - z.astype(np.float64)
    assert (depth32 == depth_exact).all()


def test_extreme_relief_coarsens_the_quantum_instead_of_overflowing():
    z, bits = quantise(np.linspace(0.0, 6000.0, 1000))  # Andes-scale relief
    assert bits < 16
    scaled = z.astype(np.float64) * 2.0**bits
    assert (scaled == np.round(scaled)).all()
    assert (np.abs(scaled) < 2.0**24).all()
