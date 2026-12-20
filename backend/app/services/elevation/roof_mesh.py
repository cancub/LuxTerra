"""
3D custom roof mesh normalization, triangulation, footprint projection, and
vectorized barycentric rasterization onto the 1 m HRDEM elevation grid.
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from shapely.geometry import MultiPoint, Polygon as ShapelyPolygon
from shapely import delaunay_triangles
from shapely.ops import unary_union

MAX_ROOF_MESH_VERTICES = 2000
MAX_ROOF_MESH_TRIANGLES = 4000
FEET_TO_METERS = 0.3048
METERS_PER_DEG_LAT = 111320.0


def _meters_per_deg_lon(lat_deg: float) -> float:
    return max(1e-6, METERS_PER_DEG_LAT * math.cos(math.radians(lat_deg)))


def _triangulate_xy_vertices(verts: List[List[float]]) -> List[List[int]]:
    """
    Auto-triangulate 3D roof vertices over their 2D XY projection using Shapely's
    Delaunay triangulation. When duplicate XY coordinates exist (e.g. stacked points),
    prefer the vertex with the highest Z (upper shadow-casting envelope).
    """
    if len(verts) < 3:
        return []

    # Map rounded (x, y) -> index with highest Z
    xy_to_idx: Dict[Tuple[float, float], int] = {}
    for idx, v in enumerate(verts):
        key = (round(v[0], 4), round(v[1], 4))
        prev = xy_to_idx.get(key)
        if prev is None or v[2] > verts[prev][2]:
            xy_to_idx[key] = idx

    unique_keys = list(xy_to_idx.keys())
    if len(unique_keys) < 3:
        return []

    mp = MultiPoint([(k[0], k[1]) for k in unique_keys])
    tri_coll = delaunay_triangles(mp, tolerance=0.0, only_edges=False)
    geoms = list(getattr(tri_coll, "geoms", [tri_coll]))

    # Build fast lookup array for nearest unique XY
    pts_arr = np.array(unique_keys, dtype=np.float64)
    idx_arr = np.array([xy_to_idx[k] for k in unique_keys], dtype=np.int64)

    triangles: List[List[int]] = []
    for geom in geoms:
        if not isinstance(geom, ShapelyPolygon) or geom.is_empty:
            continue
        coords = list(geom.exterior.coords)[:-1]
        if len(coords) != 3:
            continue
        tri_idx: List[int] = []
        for cx, cy in coords:
            key = (round(cx, 4), round(cy, 4))
            hit = xy_to_idx.get(key)
            if hit is None:
                dists = (pts_arr[:, 0] - cx) ** 2 + (pts_arr[:, 1] - cy) ** 2
                hit = int(idx_arr[int(np.argmin(dists))])
            tri_idx.append(hit)
        if len(set(tri_idx)) == 3:
            triangles.append(tri_idx)
            if len(triangles) >= MAX_ROOF_MESH_TRIANGLES:
                break
    return triangles


def _compute_hull_indices(verts: List[List[float]]) -> List[int]:
    """Return ordered vertex indices along the 2D convex hull of the roof vertices."""
    if len(verts) < 3:
        return list(range(len(verts)))

    xy_to_idx: Dict[Tuple[float, float], int] = {}
    for idx, v in enumerate(verts):
        key = (round(v[0], 4), round(v[1], 4))
        prev = xy_to_idx.get(key)
        if prev is None or v[2] > verts[prev][2]:
            xy_to_idx[key] = idx

    unique_keys = list(xy_to_idx.keys())
    if len(unique_keys) < 3:
        return [xy_to_idx[k] for k in unique_keys]

    hull = MultiPoint([(k[0], k[1]) for k in unique_keys]).convex_hull
    if not isinstance(hull, ShapelyPolygon) or hull.is_empty:
        return [xy_to_idx[k] for k in unique_keys]

    pts_arr = np.array(unique_keys, dtype=np.float64)
    idx_arr = np.array([xy_to_idx[k] for k in unique_keys], dtype=np.int64)
    hull_indices: List[int] = []
    for cx, cy in list(hull.exterior.coords)[:-1]:
        key = (round(cx, 4), round(cy, 4))
        hit = xy_to_idx.get(key)
        if hit is None:
            dists = (pts_arr[:, 0] - cx) ** 2 + (pts_arr[:, 1] - cy) ** 2
            hit = int(idx_arr[int(np.argmin(dists))])
        if not hull_indices or hull_indices[-1] != hit:
            hull_indices.append(hit)
    return hull_indices


def _triangulate_ngon_face(
    vertices: Sequence[Sequence[float]],
    idxs: Sequence[int],
) -> List[List[int]]:
    """
    Ear-clipping triangulation of a simple 2D (XY-projected) N-gon face.
    Handles concave polygons cleanly (unlike fan triangulation from vertex 0,
    which creates folded/overlapping triangles across concave notches).
    """
    ring = list(idxs)
    if len(ring) >= 2 and ring[0] == ring[-1]:
        ring.pop()
    if len(ring) < 3:
        return []
    if len(ring) == 3:
        return [ring] if len(set(ring)) == 3 else []

    signed_area = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = vertices[ring[i]][0], vertices[ring[i]][1]
        x2, y2 = vertices[ring[(i + 1) % n]][0], vertices[ring[(i + 1) % n]][1]
        signed_area += x1 * y2 - x2 * y1
    if abs(signed_area) < 1e-9:
        return []
    if signed_area < 0.0:
        ring.reverse()

    def _cross2d(a: int, b: int, c: int) -> float:
        ax, ay = vertices[a][0], vertices[a][1]
        bx, by = vertices[b][0], vertices[b][1]
        cx, cy = vertices[c][0], vertices[c][1]
        return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)

    def _point_in_tri(p: int, a: int, b: int, c: int) -> bool:
        c1 = _cross2d(a, b, p)
        c2 = _cross2d(b, c, p)
        c3 = _cross2d(c, a, p)
        return c1 >= -1e-9 and c2 >= -1e-9 and c3 >= -1e-9

    tris: List[List[int]] = []
    remaining = list(ring)
    guard = 0
    max_iters = len(remaining) * len(remaining) + 16
    while len(remaining) > 3 and guard < max_iters:
        guard += 1
        ear_found = False
        m = len(remaining)
        for i in range(m):
            prev_i = remaining[(i - 1) % m]
            curr_i = remaining[i]
            next_i = remaining[(i + 1) % m]
            if _cross2d(prev_i, curr_i, next_i) <= 1e-9:
                continue
            contains_other = False
            for j in range(m):
                test_i = remaining[j]
                if test_i in (prev_i, curr_i, next_i):
                    continue
                if _point_in_tri(test_i, prev_i, curr_i, next_i):
                    contains_other = True
                    break
            if not contains_other:
                tris.append([prev_i, curr_i, next_i])
                remaining.pop(i)
                ear_found = True
                break
        if not ear_found:
            dropped = False
            for i in range(m):
                prev_i = remaining[(i - 1) % m]
                curr_i = remaining[i]
                next_i = remaining[(i + 1) % m]
                if abs(_cross2d(prev_i, curr_i, next_i)) <= 1e-7:
                    remaining.pop(i)
                    dropped = True
                    break
            if not dropped:
                break

    if len(remaining) == 3 and abs(_cross2d(remaining[0], remaining[1], remaining[2])) > 1e-9:
        tris.append(remaining)
    return tris


def normalize_roof_mesh(
    vertices: Sequence[Sequence[float]],
    faces: Optional[Sequence[Sequence[int]]] = None,
    units: str = "meters",
) -> Dict[str, Any]:
    """
    Validate, convert units, center XY around bounding-box midpoint, triangulate faces
    (either fanning provided N-gons or auto-triangulating XY via Delaunay), and compute
    the 2D outer hull vertex indices.
    """
    if not isinstance(vertices, (list, tuple)) or len(vertices) < 3:
        raise ValueError("Roof mesh requires at least 3 3D vertices [[x, y, z], ...].")
    if len(vertices) > MAX_ROOF_MESH_VERTICES:
        raise ValueError(f"Roof mesh cannot exceed {MAX_ROOF_MESH_VERTICES} vertices.")

    unit_norm = (units or "meters").strip().lower()
    if unit_norm in ("m", "meter", "meters", "metre", "metres"):
        u_scale = 1.0
    elif unit_norm in ("ft", "foot", "feet"):
        u_scale = FEET_TO_METERS
    else:
        raise ValueError("units must be 'meters' or 'feet'.")

    raw_verts: List[List[float]] = []
    for i, pt in enumerate(vertices):
        if not isinstance(pt, (list, tuple)) or len(pt) < 3:
            raise ValueError(f"Vertex {i} must be [x, y, z].")
        x, y, z = float(pt[0]) * u_scale, float(pt[1]) * u_scale, float(pt[2]) * u_scale
        if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
            raise ValueError(f"Vertex {i} contains non-finite coordinates.")
        raw_verts.append([x, y, z])

    xs = [v[0] for v in raw_verts]
    ys = [v[1] for v in raw_verts]
    zs = [v[2] for v in raw_verts]
    span_x = max(xs) - min(xs)
    span_y = max(ys) - min(ys)
    if span_x < 0.2 and span_y < 0.2:
        raise ValueError("Roof vertices are degenerate (horizontal span < 0.2 m).")
    if span_x > 500.0 or span_y > 500.0:
        raise ValueError("Roof horizontal span exceeds maximum 500 m.")

    cx = 0.5 * (min(xs) + max(xs))
    cy = 0.5 * (min(ys) + max(ys))
    z_shift = -min(zs) if min(zs) < 0.0 else 0.0

    centered: List[List[float]] = [
        [round(v[0] - cx, 4), round(v[1] - cy, 4), round(v[2] + z_shift, 4)]
        for v in raw_verts
    ]

    n_verts = len(centered)
    triangles: List[List[int]] = []
    if faces is not None and len(faces) > 0:
        for f_idx, face in enumerate(faces):
            if not isinstance(face, (list, tuple)) or len(face) < 3:
                raise ValueError(f"Face {f_idx} must have at least 3 vertex indices.")
            idxs = [int(v) for v in face]
            for vi in idxs:
                if vi < 0 or vi >= n_verts:
                    raise ValueError(f"Face {f_idx} references out-of-range vertex index {vi}.")
            # Ear-clipping triangulation for N-gon faces (handles concave roofs cleanly)
            for tri in _triangulate_ngon_face(centered, idxs):
                if len(set(tri)) == 3:
                    triangles.append(tri)
                    if len(triangles) > MAX_ROOF_MESH_TRIANGLES:
                        raise ValueError(f"Roof mesh cannot exceed {MAX_ROOF_MESH_TRIANGLES} triangles.")
    else:
        triangles = _triangulate_xy_vertices(centered)

    if not triangles:
        raise ValueError("Could not form any valid triangles from the supplied roof vertices.")

    hull_indices = _compute_hull_indices(centered)
    if len(hull_indices) < 3:
        raise ValueError("Roof vertices must have a non-degenerate 2D footprint (at least 3 hull points).")

    return {
        "mesh_vertices": centered,
        "mesh_faces": triangles,
        "mesh_hull_indices": hull_indices,
        "width_m": round(span_x, 2),
        "depth_m": round(span_y, 2),
        "max_height_m": round(max(v[2] for v in centered), 2),
        "min_height_m": round(min(v[2] for v in centered), 2),
    }


def transform_mesh_vertices_local(
    vertices: Sequence[Sequence[float]],
    rotation_deg: float = 0.0,
    scale: float = 1.0,
    scale_z: bool = True,
    eave_offset_m: float = 0.0,
) -> np.ndarray:
    """
    Transform local roof vertices (x=East, y=North, z=Height above ground) by:
      1. Scaling XY by `scale` (and Z by `scale` when `scale_z` is True)
      2. Rotating clockwise by `rotation_deg` around the local origin (0, 0)
      3. Shifting Z by `eave_offset_m` (clamped >= 0.0)
    Returns float64 ndarray of shape (N, 3).
    """
    arr = np.asarray(vertices, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[1] < 3:
        return np.zeros((0, 3), dtype=np.float64)

    s_xy = max(0.05, min(20.0, float(scale)))
    s_z = s_xy if scale_z else 1.0
    rad = math.radians(float(rotation_deg))
    cos_a = math.cos(rad)
    sin_a = math.sin(rad)

    x = arr[:, 0] * s_xy
    y = arr[:, 1] * s_xy
    # Clockwise rotation from North (+Y)
    rx = x * cos_a + y * sin_a
    ry = -x * sin_a + y * cos_a
    rz = np.maximum(0.0, arr[:, 2] * s_z + float(eave_offset_m))

    return np.column_stack((rx, ry, rz))


def compute_mesh_footprint_wgs84(
    vertices: Sequence[Sequence[float]],
    anchor_lng_lat: Sequence[float],
    rotation_deg: float = 0.0,
    scale: float = 1.0,
    hull_indices: Optional[Sequence[int]] = None,
    faces: Optional[Sequence[Sequence[int]]] = None,
) -> Tuple[List[List[float]], List[float]]:
    """
    Project the transformed 2D footprint of a custom roof mesh into a closed WGS84 polygon
    and [min_lon, min_lat, max_lon, max_lat] bounding box centered at `anchor_lng_lat`.
    When `faces` are provided, computes the exact concave 2D union of the roof triangles
    instead of a convex hull.
    """
    lon0 = float(anchor_lng_lat[0])
    lat0 = float(anchor_lng_lat[1])
    transformed = transform_mesh_vertices_local(vertices, rotation_deg=rotation_deg, scale=scale, scale_z=False)
    m_per_lon = _meters_per_deg_lon(lat0)

    ring: List[List[float]] = []
    if faces and len(faces) > 0:
        tri_polys = []
        n_v = len(transformed)
        for tri in faces:
            if len(tri) < 3:
                continue
            i0, i1, i2 = int(tri[0]), int(tri[1]), int(tri[2])
            if 0 <= i0 < n_v and 0 <= i1 < n_v and 0 <= i2 < n_v:
                p = ShapelyPolygon([
                    (float(transformed[i0, 0]), float(transformed[i0, 1])),
                    (float(transformed[i1, 0]), float(transformed[i1, 1])),
                    (float(transformed[i2, 0]), float(transformed[i2, 1])),
                ])
                if p.is_valid and p.area > 1e-6:
                    tri_polys.append(p)
        if tri_polys:
            merged = unary_union(tri_polys)
            if merged.geom_type == "MultiPolygon":
                merged = max(merged.geoms, key=lambda g: g.area)
            if isinstance(merged, ShapelyPolygon) and not merged.is_empty:
                for ex, ny in merged.exterior.coords:
                    ring.append([round(lon0 + float(ex) / m_per_lon, 7), round(lat0 + float(ny) / METERS_PER_DEG_LAT, 7)])

    if len(ring) < 3:
        indices = list(hull_indices) if hull_indices and len(hull_indices) >= 3 else _compute_hull_indices(vertices)
        for idx in indices:
            if 0 <= idx < len(transformed):
                ex, ny = float(transformed[idx, 0]), float(transformed[idx, 1])
                ring.append([round(lon0 + ex / m_per_lon, 7), round(lat0 + ny / METERS_PER_DEG_LAT, 7)])

    if len(ring) >= 3 and (ring[0][0] != ring[-1][0] or ring[0][1] != ring[-1][1]):
        ring.append([ring[0][0], ring[0][1]])

    lons = [p[0] for p in ring]
    lats = [p[1] for p in ring]
    bbox = [min(lons), min(lats), max(lons), max(lats)] if ring else [lon0, lat0, lon0, lat0]
    return ring, bbox


def rasterize_custom_roof_heights(
    xs_2d: np.ndarray,
    ys_2d: np.ndarray,
    spec: Any,
    anchor_easting: float,
    anchor_northing: float,
    return_normals: bool = False,
):
    """
    Rasterize a custom 3D roof mesh onto the metric grid `(xs_2d, ys_2d)` using
    vectorized barycentric interpolation per triangle, taking the upper envelope
    (`np.maximum`) when triangles overlap vertically.

    Returns `(roof_mask, heights_above_ground_m)` by default, or
    `(roof_mask, heights_above_ground_m, normals_xyz)` when `return_normals=True`.
    """
    raw_verts = getattr(spec, "mesh_vertices", None)
    raw_faces = getattr(spec, "mesh_faces", None)
    if not raw_verts or len(raw_verts) < 3:
        empty = np.zeros(xs_2d.shape, dtype=bool)
        zeros_h = np.zeros(xs_2d.shape, dtype=np.float64)
        if return_normals:
            norms = np.zeros((*xs_2d.shape, 3), dtype=np.float32)
            norms[:, :, 2] = 1.0
            return empty, zeros_h, norms
        return empty, zeros_h

    rotation_deg = float(getattr(spec, "rotation_deg", 0.0) or 0.0)
    scale = float(getattr(spec, "scale", 1.0) or 1.0)
    scale_z = bool(getattr(spec, "scale_z", True))
    eave_offset_m = float(getattr(spec, "eave_offset_m", 0.0) or 0.0)

    verts_local = transform_mesh_vertices_local(
        raw_verts,
        rotation_deg=rotation_deg,
        scale=scale,
        scale_z=scale_z,
        eave_offset_m=eave_offset_m,
    )
    verts_x = verts_local[:, 0] + float(anchor_easting)
    verts_y = verts_local[:, 1] + float(anchor_northing)
    verts_z = verts_local[:, 2]

    faces = raw_faces if raw_faces and len(raw_faces) > 0 else _triangulate_xy_vertices(raw_verts)

    h, w = xs_2d.shape
    roof_mask = np.zeros((h, w), dtype=bool)
    heights = np.zeros((h, w), dtype=np.float64)
    normals = np.zeros((h, w, 3), dtype=np.float32) if return_normals else None
    if normals is not None:
        normals[:, :, 2] = 1.0
    if h == 0 or w == 0 or not faces:
        return (roof_mask, heights, normals) if return_normals else (roof_mask, heights)

    xs_1d = xs_2d[0, :]
    ys_1d = ys_2d[:, 0]
    x_min_grid, x_max_grid = float(xs_1d[0]), float(xs_1d[-1])
    y_top_grid, y_bot_grid = float(ys_1d[0]), float(ys_1d[-1])
    dx = (x_max_grid - x_min_grid) / max(1, w - 1) if w > 1 else 1.0
    dy = (y_top_grid - y_bot_grid) / max(1, h - 1) if h > 1 else 1.0
    if dx <= 0 or dy <= 0:
        return (roof_mask, heights, normals) if return_normals else (roof_mask, heights)

    n_v = len(verts_x)
    eps = -1e-4

    for tri in faces:
        if len(tri) < 3:
            continue
        i0, i1, i2 = int(tri[0]), int(tri[1]), int(tri[2])
        if i0 < 0 or i1 < 0 or i2 < 0 or i0 >= n_v or i1 >= n_v or i2 >= n_v:
            continue

        x0, y0, z0 = verts_x[i0], verts_y[i0], verts_z[i0]
        x1, y1, z1 = verts_x[i1], verts_y[i1], verts_z[i1]
        x2, y2, z2 = verts_x[i2], verts_y[i2], verts_z[i2]

        denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(denom) < 1e-9:
            continue

        # Compute upward unit normal (nx, ny, nz) with nz > 0
        ux, uy, uz = x1 - x0, y1 - y0, z1 - z0
        vx, vy, vz = x2 - x0, y2 - y0, z2 - z0
        nx = uy * vz - uz * vy
        ny = uz * vx - ux * vz
        nz = ux * vy - uy * vx
        if nz < 0.0:
            nx, ny, nz = -nx, -ny, -nz
        n_len = math.sqrt(nx * nx + ny * ny + nz * nz)
        if n_len < 1e-9 or (nz / n_len) <= 1e-4:
            continue
        nx_u = float(nx / n_len)
        ny_u = float(ny / n_len)
        nz_u = float(nz / n_len)

        tx_min = min(x0, x1, x2)
        tx_max = max(x0, x1, x2)
        ty_min = min(y0, y1, y2)
        ty_max = max(y0, y1, y2)

        c0 = max(0, int(math.floor((tx_min - x_min_grid) / dx)) - 1)
        c1 = min(w, int(math.ceil((tx_max - x_min_grid) / dx)) + 2)
        r0 = max(0, int(math.floor((y_top_grid - ty_max) / dy)) - 1)
        r1 = min(h, int(math.ceil((y_top_grid - ty_min) / dy)) + 2)
        if c1 <= c0 or r1 <= r0:
            continue

        sub_x = xs_2d[r0:r1, c0:c1]
        sub_y = ys_2d[r0:r1, c0:c1]

        inv_denom = 1.0 / denom
        w0 = ((y1 - y2) * (sub_x - x2) + (x2 - x1) * (sub_y - y2)) * inv_denom
        w1 = ((y2 - y0) * (sub_x - x2) + (x0 - x2) * (sub_y - y2)) * inv_denom
        w2 = 1.0 - w0 - w1

        inside = (w0 >= eps) & (w1 >= eps) & (w2 >= eps)
        if not np.any(inside):
            continue

        z_interp = w0[inside] * z0 + w1[inside] * z1 + w2[inside] * z2
        sub_h = heights[r0:r1, c0:c1]
        sub_m = roof_mask[r0:r1, c0:c1]
        prev_m = sub_m[inside]
        prev_h = sub_h[inside]
        take_new = (~prev_m) | (z_interp >= prev_h)
        if np.any(take_new):
            updated_h = np.where(take_new, z_interp, prev_h)
            sub_h[inside] = updated_h
            sub_m[inside] = True
            if normals is not None:
                sub_n = normals[r0:r1, c0:c1]
                cur_n = sub_n[inside]
                cur_n[take_new, 0] = nx_u
                cur_n[take_new, 1] = ny_u
                cur_n[take_new, 2] = nz_u
                sub_n[inside] = cur_n

    return (roof_mask, heights, normals) if return_normals else (roof_mask, heights)
