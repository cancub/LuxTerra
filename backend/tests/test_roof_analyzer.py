"""
Unit tests for Stage 3 LiDAR roof smoothness & planarity analysis.
"""

import numpy as np

from backend.app.services.elevation.roof_analyzer import (
    analyze_roof_from_arrays,
    evaluate_denoised_roof_heights,
)


def _make_grid(size=24):
    dtm = np.full((size, size), 100.0, dtype=np.float64)
    mask = np.zeros((size, size), dtype=bool)
    mask[4:20, 4:20] = True
    return dtm, mask


def test_flat_roof_detected_as_likely_roof():
    rng = np.random.default_rng(1)
    dtm, mask = _make_grid(24)
    dsm = dtm.copy()
    dsm[mask] = 105.0 + rng.normal(0.0, 0.05, size=int(np.sum(mask)))

    res = analyze_roof_from_arrays(dsm, dtm, mask)
    assert res.verdict == "likely_roof"
    assert res.model_type == "single_plane"
    assert res.rmse_m < 0.2
    assert res.inlier_ratio >= 0.95
    assert 4.7 <= res.estimated_eave_m <= 5.3


def test_shed_roof_detected_as_likely_roof_single_plane():
    rng = np.random.default_rng(2)
    dtm, mask = _make_grid(24)
    dsm = dtm.copy()
    rr, cc = np.indices(dtm.shape)
    dsm[mask] = 103.0 + 0.25 * (cc[mask] - 4) + rng.normal(0.0, 0.06, size=int(np.sum(mask)))

    res = analyze_roof_from_arrays(dsm, dtm, mask)
    assert res.verdict == "likely_roof"
    assert res.model_type == "single_plane"
    assert res.rmse_m < 0.25


def test_symmetric_gable_roof_detected_as_gable_auto():
    rng = np.random.default_rng(3)
    dtm, mask = _make_grid(26)
    dsm = dtm.copy()
    rr, cc = np.indices(dtm.shape)
    # Ridge runs along East-West (constant row = 12)
    dist = np.abs(rr - 11.5)
    roof_h = 7.5 - 0.5 * dist
    dsm[mask] = 100.0 + roof_h[mask] + rng.normal(0.0, 0.05, size=int(np.sum(mask)))

    res = analyze_roof_from_arrays(dsm, dtm, mask)
    assert res.verdict == "likely_roof"
    assert res.model_type == "gable_auto"
    assert len(res.planes) == 2
    assert res.rmse_m < 0.25
    assert res.estimated_ridge_m > res.estimated_eave_m + 1.5


def test_uncertain_noisy_surface():
    rng = np.random.default_rng(4)
    dtm, mask = _make_grid(24)
    dsm = dtm.copy()
    dsm[mask] = 106.0 + rng.normal(0.0, 0.78, size=int(np.sum(mask)))

    res = analyze_roof_from_arrays(dsm, dtm, mask)
    assert res.verdict == "uncertain"
    assert 0.50 < res.rmse_m <= 1.10


def test_tall_chaotic_canopy_rejected_as_likely_trees():
    rng = np.random.default_rng(5)
    dtm, mask = _make_grid(24)
    dsm = dtm.copy()
    # Gore-like 17 m forest canopy with high roughness
    dsm[mask] = 117.0 + rng.normal(0.0, 2.2, size=int(np.sum(mask)))

    res = analyze_roof_from_arrays(dsm, dtm, mask)
    assert res.verdict == "likely_trees"
    assert res.p90_height_m > 14.0


def test_too_small_and_ground_level_return_insufficient_data():
    dtm = np.full((10, 10), 100.0)
    tiny_mask = np.zeros((10, 10), dtype=bool)
    tiny_mask[2:4, 2:4] = True  # 4 pixels < 6
    assert analyze_roof_from_arrays(dtm + 5.0, dtm, tiny_mask).verdict == "insufficient_data"

    dtm2, mask2 = _make_grid(24)
    assert analyze_roof_from_arrays(dtm2 + 0.3, dtm2, mask2).verdict == "insufficient_data"


def test_ridge_guided_asymmetric_gable_fit():
    rng = np.random.default_rng(11)
    dtm, mask = _make_grid(26)  # interior cols/rows 5..18, center 11.5
    dsm = dtm.copy()
    rr, _ = np.indices(dtm.shape)
    # Off-center ridge at row = 9.0 (local y = +2.5 m north of centroid 11.5)
    ridge_row = 9.0
    roof_h = np.where(rr < ridge_row, 8.0 - 0.8 * (ridge_row - rr), 8.0 - 0.35 * (rr - ridge_row))
    dsm[mask] = 100.0 + roof_h[mask] + rng.normal(0.0, 0.04, size=int(np.sum(mask)))

    # With explicit ridge line at y = +2.5
    res_guided = analyze_roof_from_arrays(
        dsm, dtm, mask, ridge_line_xy=[(-10.0, 2.5), (10.0, 2.5)]
    )
    assert res_guided.verdict == "likely_roof"
    assert res_guided.model_type == "ridge_guided"
    assert len(res_guided.planes) == 2
    assert res_guided.rmse_m < 0.15


def test_evaluate_denoised_roof_heights_removes_outlier_spikes():
    dtm, mask = _make_grid(24)
    dsm = dtm.copy()
    dsm[mask] = 105.0
    # Inject a few overhanging branch / noise spikes
    dsm[10, 10] = 112.0
    dsm[11, 12] = 111.5

    denoised = evaluate_denoised_roof_heights(dsm, dtm, mask)
    assert denoised is not None
    # Spikes should be flattened back to ~5.0 m above base DTM
    assert abs(float(denoised[10, 10]) - 5.0) < 0.3
    assert abs(float(denoised[11, 12]) - 5.0) < 0.3
