"""
Unit and API tests for 1-click DSM-DTM canopy/building object selection.
"""

import numpy as np
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.app.dependencies import get_elevation_provider
from backend.app.services.elevation.object_selector import (
    extract_object_mask_from_chm,
    select_canopy_object,
)


class _StubElevationProvider:
    def __init__(self, chm_grid: np.ndarray, crs: str = "EPSG:32618"):
        self._chm = chm_grid.astype(np.float32)
        self._crs = crs
        # Centered around Montreal test area (~607900, 5039800 in EPSG:32618)
        self._min_x = 607850.0
        self._min_y = 5039750.0
        self._h, self._w = self._chm.shape

    def get_elevation_window(
        self,
        min_lon: float,
        min_lat: float,
        max_lon: float,
        max_lat: float,
        buffer_meters: float = 30.0,
        target_resolution_m: float = 1.0,
    ):
        dtm = np.full((self._h, self._w), 100.0, dtype=np.float32)
        dsm = dtm + self._chm
        return {
            "dtm": dtm,
            "dsm": dsm,
            "chm": self._chm,
            "buffered_elevation": dtm,
            "crs": self._crs,
            "geo_info": {
                "target_crs": self._crs,
                "buffered_bounds_metric": [
                    self._min_x,
                    self._min_y,
                    self._min_x + self._w * 1.0,
                    self._min_y + self._h * 1.0,
                ],
            },
        }


def test_extract_object_mask_isolates_pitched_roof_from_taller_tree():
    chm = np.zeros((40, 40), dtype=np.float32)
    # 10x12 house roof (pitched 3.5m -> 5.5m)
    for r in range(10, 20):
        for c in range(10, 22):
            chm[r, c] = 3.5 + (2.0 * (1.0 - abs(r - 14.5) / 5.0))
    # Taller adjacent tree (14m) touching at c=22 (step jump > 2.2m)
    chm[12:18, 22:27] = 14.0

    mask = extract_object_mask_from_chm(chm, seed_r=15, seed_c=15, dx_m=1.0, dy_m=1.0)
    assert int(mask[10:20, 10:22].sum()) == 120
    assert int(mask[12:18, 22:27].sum()) == 0


def test_aggressiveness_scales_selection_extent():
    chm = np.zeros((40, 40), dtype=np.float32)
    chm[12:20, 12:20] = 6.0  # Main roof
    chm[12:20, 20:24] = 3.2  # Lower attached porch (2.8m step down)
    strict = extract_object_mask_from_chm(chm, seed_r=15, seed_c=15, dx_m=1.0, dy_m=1.0, aggressiveness=0.0)
    broad = extract_object_mask_from_chm(chm, seed_r=15, seed_c=15, dx_m=1.0, dy_m=1.0, aggressiveness=1.0)
    assert int(strict.sum()) == 64
    assert int(broad.sum()) == 96


def test_dilate_mask_expands_pixel_by_pixel():
    from backend.app.services.elevation.object_selector import dilate_mask
    base = np.zeros((20, 20), dtype=np.uint8)
    base[8:12, 8:12] = 1  # 4x4 = 16 px
    assert int(dilate_mask(base, 1).sum()) == 36  # 6x6
    assert int(dilate_mask(base, 2).sum()) == 64  # 8x8


def test_select_canopy_object_returns_polygon_and_handles_bare_ground():
    chm = np.zeros((100, 100), dtype=np.float32)
    chm[40:55, 42:58] = 5.0  # 15m x 16m house near center (50, 50)
    provider = _StubElevationProvider(chm)

    # Convert center (607900, 5039800) back to WGS84
    from backend.app.services.elevation.geo_utils import get_transformer
    to_wgs = get_transformer("EPSG:32618", "EPSG:4326")
    lon_hit, lat_hit = to_wgs.transform(607900.0, 5039800.0)

    res = select_canopy_object(provider, lon=lon_hit, lat=lat_hit)
    assert res.found is True
    assert res.polygon is not None and len(res.polygon) >= 4
    assert 200.0 <= res.area_m2 <= 280.0
    assert res.max_height_m == 5.0

    # Bare ground far from building
    lon_miss, lat_miss = to_wgs.transform(607860.0, 5039760.0)
    miss = select_canopy_object(provider, lon=lon_miss, lat=lat_miss)
    assert miss.found is False
    assert miss.polygon is None


def test_select_object_api_endpoint():
    chm = np.zeros((100, 100), dtype=np.float32)
    chm[42:58, 42:58] = 6.2
    provider = _StubElevationProvider(chm)

    from backend.app.services.elevation.geo_utils import get_transformer
    to_wgs = get_transformer("EPSG:32618", "EPSG:4326")
    lon_hit, lat_hit = to_wgs.transform(607900.0, 5039800.0)

    app.dependency_overrides[get_elevation_provider] = lambda: provider
    try:
        client = TestClient(app)
        resp = client.post("/api/elevation/select-object", json={"lon": lon_hit, "lat": lat_hit})
        assert resp.status_code == 200
        data = resp.json()
        assert data["found"] is True
        assert len(data["polygon"]) >= 4
        assert data["max_height_m"] > 6.0
    finally:
        app.dependency_overrides.clear()
