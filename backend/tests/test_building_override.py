import math
import numpy as np
import pytest

from backend.app.schemas.simulate import BuildingSpec, ShadeOverride
from backend.app.services.simulator import compute_building_roof_heights, _apply_shade_overrides


def _make_grid(width_m=20, height_m=10):
    xs_1d = np.arange(0.5, width_m, 1.0, dtype=np.float64)
    ys_1d = np.arange(0.5, height_m, 1.0, dtype=np.float64)
    xs_2d, ys_2d = np.meshgrid(xs_1d, ys_1d)
    mask = np.ones_like(xs_2d, dtype=bool)
    return xs_2d, ys_2d, mask


def test_compute_building_roof_heights_all_presets():
    xs_2d, ys_2d, mask = _make_grid(20, 10)

    # Flat: uniform eave height
    h_flat = compute_building_roof_heights(
        xs_2d, ys_2d, mask, BuildingSpec(roof_type="flat", eave_height_m=6.0, roof_pitch_deg=0.0)
    )
    assert np.allclose(h_flat, 6.0)

    # Gable with ridge along East-West (azimuth 90 deg), width across N-S = 10 m (half_w = 4.5 m)
    h_gable = compute_building_roof_heights(
        xs_2d, ys_2d, mask, BuildingSpec(roof_type="gable", eave_height_m=6.0, roof_pitch_deg=30.0, ridge_azimuth_deg=90.0)
    )
    assert float(np.min(h_gable)) == pytest.approx(6.0, abs=0.05)
    expected_peak = 6.0 + 4.5 * math.tan(math.radians(30.0))
    assert float(np.max(h_gable)) == pytest.approx(expected_peak, abs=0.35)

    # Hip: peak matches gable center, corners lower than ridge
    h_hip = compute_building_roof_heights(
        xs_2d, ys_2d, mask, BuildingSpec(roof_type="hip", eave_height_m=6.0, roof_pitch_deg=30.0, ridge_azimuth_deg=90.0)
    )
    assert float(np.max(h_hip)) == pytest.approx(expected_peak, abs=0.35)
    assert float(h_hip[0, 0]) == pytest.approx(6.0, abs=0.05)

    # Shed, Gambrel, A-frame all produce valid positive roof peaks > eave/knee wall
    for rtype in ("shed", "gambrel", "a_frame"):
        h = compute_building_roof_heights(
            xs_2d, ys_2d, mask, BuildingSpec(roof_type=rtype, eave_height_m=6.0, roof_pitch_deg=30.0, ridge_azimuth_deg=90.0)
        )
        assert float(np.max(h)) > float(np.min(h)) + 1.0


def test_apply_shade_overrides_simulated_building_ignores_outdated_tall_canopy():
    # Gore-like scenario: 18m forest canopy in DSM where a 1-storey house was later built
    h, w = 24, 24
    dtm = np.full((h, w), 200.0, dtype=np.float64)
    dsm = np.full((h, w), 218.0, dtype=np.float64)
    chm = np.full((h, w), 18.0, dtype=np.float64)

    # EPSG:3857 bounds around Gore, QC (-74.24, 45.75)
    from pyproj import Transformer
    to_3857 = Transformer.from_crs("EPSG:4326", "EPSG:3857", always_xy=True)
    cx, cy = to_3857.transform(-74.24, 45.75)
    bounds_3857 = (cx - 12.0, cy - 12.0, cx + 12.0, cy + 12.0)

    to_wgs = Transformer.from_crs("EPSG:3857", "EPSG:4326", always_xy=True)
    corners_3857 = [
        (cx - 5.0, cy - 4.0),
        (cx + 5.0, cy - 4.0),
        (cx + 5.0, cy + 4.0),
        (cx - 5.0, cy + 4.0),
        (cx - 5.0, cy - 4.0),
    ]
    poly_wgs = [list(to_wgs.transform(x, y)) for x, y in corners_3857]

    ov = ShadeOverride(
        type="building",
        polygon=poly_wgs,
        building=BuildingSpec(
            mode="simulated",
            storeys=1.5,
            eave_height_m=4.5,
            roof_type="gable",
            roof_pitch_deg=30.0,
            ridge_azimuth_deg=90.0,
        ),
    )

    out_dtm, out_dsm, out_chm = _apply_shade_overrides(
        dtm,
        dsm,
        chm,
        {"buffered_bounds_metric": bounds_3857, "target_crs": "EPSG:3857"},
        [ov],
    )

    # Inside house center: opaque height should be ~4.5m..7m above 200m ground, NOT 218m trees!
    center_dtm = float(out_dtm[h // 2, w // 2])
    center_dsm = float(out_dsm[h // 2, w // 2])
    assert 204.4 <= center_dtm <= 208.5
    assert center_dsm == pytest.approx(center_dtm)
    assert float(out_chm[h // 2, w // 2]) == 0.0

    # Outside house: untouched 18m forest canopy
    assert float(out_dtm[0, 0]) == 200.0
    assert float(out_dsm[0, 0]) == 218.0
    assert float(out_chm[0, 0]) == 18.0
