#!/usr/bin/env python3
"""Generate crisp, lightweight looping GIF previews for the LuxTerra New Profile Wizard."""

import math
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

OUT_DIR = Path(__file__).resolve().parent.parent / "frontend" / "public" / "wizard"
W, H = 300, 164

# Palette matching LuxTerra's satellite + warm solar glass UI
BG_FOREST = (34, 58, 39)
BG_CLEARING = (62, 89, 54)
ROAD_COLOR = (138, 134, 122)
HOUSE_COLOR = (74, 82, 92)
HOUSE_ROOF = (52, 58, 68)
ORANGE = (234, 88, 12)
AMBER = (245, 158, 11)
SUN_GOLD = (251, 191, 36)
CANOPY_GREEN = (34, 197, 94)
SLATE_GEO = (100, 116, 139)
RED_CLEAR = (239, 68, 68)
WHITE = (255, 255, 255)
INK = (30, 41, 59)

# Gore property normalized vertices (matching the real Gore lot shape)
GORE_POLY = [
    (155, 28),
    (228, 76),
    (216, 134),
    (116, 146),
    (66, 98),
    (112, 68),
]


def _font(size: int = 11):
    for p in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ):
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


FONT_SM = _font(10)
FONT_MD = _font(11)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * max(0.0, min(1.0, t))


def ease(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def draw_base_map(zoom: float = 1.0, pan_x: float = 0.0, pan_y: float = 0.0) -> Image.Image:
    img = Image.new("RGBA", (W, H), BG_FOREST + (255,))
    draw = ImageDraw.Draw(img, "RGBA")

    cx, cy = W / 2.0, H / 2.0

    def tx(x, y):
        return ((x - cx) * zoom + cx + pan_x, (y - cy) * zoom + cy + pan_y)

    # Subtle textured forest patches
    patches = [
        (40, 30, 52, (28, 50, 33, 255)),
        (250, 40, 60, (29, 52, 34, 255)),
        (150, 88, 62, BG_CLEARING + (170,)),
        (80, 128, 45, (48, 76, 44, 200)),
        (235, 130, 50, (30, 54, 36, 255)),
    ]
    for px, py, r, col in patches:
        x, y = tx(px, py)
        rr = r * zoom
        draw.ellipse([x - rr, y - rr, x + rr, y + rr], fill=col)

    # Rural road (Rue Sunrise / Rue du Lac-Frederic)
    road1 = [tx(132, 0), tx(155, 28), tx(228, 76), tx(242, 164)]
    road2 = [tx(60, 164), tx(152, 110), tx(218, 78)]
    draw.line(road1, fill=ROAD_COLOR + (190,), width=max(2, int(4 * zoom)))
    draw.line(road2, fill=ROAD_COLOR + (150,), width=max(1, int(3 * zoom)))

    # House footprint near center
    hx, hy = tx(152, 74)
    hw, hh = 11 * zoom, 8 * zoom
    draw.rectangle([hx - hw, hy - hh, hx + hw, hy + hh], fill=HOUSE_ROOF + (255,), outline=(226, 232, 240, 180), width=1)

    # Tree crowns
    trees = [
        (118, 92, 11), (132, 102, 12), (146, 108, 10), (168, 98, 13),
        (184, 86, 12), (195, 104, 11), (105, 80, 10), (174, 58, 11),
        (134, 52, 10), (112, 116, 12), (162, 124, 11), (190, 122, 10),
    ]
    for tx0, ty0, tr in trees:
        x, y = tx(tx0, ty0)
        rr = tr * zoom
        draw.ellipse([x - rr, y - rr, x + rr, y + rr], fill=(24, 68, 36, 220), outline=(42, 96, 52, 180))

    return img


def draw_cursor(draw: ImageDraw.ImageDraw, x: float, y: float, clicking: bool = False):
    pts = [(x, y), (x, y + 13), (x + 3.5, y + 10), (x + 6.5, y + 15), (x + 8.5, y + 14), (x + 5.5, y + 9), (x + 10, y + 9)]
    draw.polygon(pts, fill=WHITE + (255,), outline=INK + (255,))
    if clicking:
        draw.ellipse([x - 6, y - 6, x + 6, y + 6], outline=SUN_GOLD + (230,), width=2)


def draw_badge(draw: ImageDraw.ImageDraw, text: str, x: int = 8, y: int = 8, accent=ORANGE):
    bbox = draw.textbbox((0, 0), text, font=FONT_SM)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    pad_x, pad_y = 7, 4
    draw.rounded_rectangle(
        [x, y, x + tw + pad_x * 2, y + th + pad_y * 2],
        radius=6,
        fill=(255, 255, 255, 232),
        outline=accent + (180,),
        width=1,
    )
    draw.text((x + pad_x, y + pad_y - 1), text, fill=INK + (255,), font=FONT_SM)


def draw_dashed_poly(draw: ImageDraw.ImageDraw, pts, color, width=2, close=True):
    n = len(pts)
    limit = n if close else n - 1
    for i in range(limit):
        p1 = pts[i]
        p2 = pts[(i + 1) % n]
        dist = math.hypot(p2[0] - p1[0], p2[1] - p1[1])
        steps = max(1, int(dist / 7))
        for s in range(0, steps, 2):
            t0 = s / steps
            t1 = min(1.0, (s + 1) / steps)
            a = (lerp(p1[0], p2[0], t0), lerp(p1[1], p2[1], t0))
            b = (lerp(p1[0], p2[0], t1), lerp(p1[1], p2[1], t1))
            draw.line([a, b], fill=color, width=width)


def save_gif(frames, name: str, duration_ms: int = 90):
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    pal_frames = [f.convert("RGB").quantize(colors=128, method=Image.Quantize.MEDIANCUT) for f in frames]
    out_path = OUT_DIR / name
    pal_frames[0].save(
        out_path,
        save_all=True,
        append_images=pal_frames[1:],
        duration=duration_ms,
        loop=0,
        optimize=True,
    )
    print(f"Generated {out_path} ({len(frames)} frames, {out_path.stat().st_size // 1024} KB)")


def make_step1_spot():
    frames = []
    # Phase 1: Search bar typing "Gore" (0..11)
    query = "Gore, QC"
    for i in range(12):
        img = draw_base_map(zoom=0.72)
        draw = ImageDraw.Draw(img, "RGBA")
        # Search pill
        draw.rounded_rectangle([72, 10, 228, 32], radius=11, fill=(255, 255, 255, 240), outline=(203, 213, 225, 255))
        typed = query[: max(1, int((i + 1) / 12 * len(query)))]
        draw.text((84, 15), f"Q  {typed}|", fill=INK + (255,), font=FONT_SM)
        frames.append(img)

    # Phase 2: Zoom in onto property (12..21)
    for i in range(10):
        t = ease(i / 9.0)
        img = draw_base_map(zoom=lerp(0.72, 1.05, t))
        draw = ImageDraw.Draw(img, "RGBA")
        draw.rounded_rectangle([72, 10, 228, 32], radius=11, fill=(255, 255, 255, 235), outline=(203, 213, 225, 255))
        draw.text((84, 15), "Q  Gore, QC", fill=INK + (255,), font=FONT_SM)
        cx = lerp(220, 152, t)
        cy = lerp(26, 76, t)
        draw_cursor(draw, cx, cy)
        frames.append(img)

    # Phase 3: Click + 40px sunny golden wave ripple (22..35)
    for i in range(14):
        t = i / 13.0
        img = draw_base_map(zoom=1.05)
        draw = ImageDraw.Draw(img, "RGBA")
        r = lerp(4, 40, ease(t))
        alpha = int(lerp(240, 0, t))
        fill_a = int(lerp(110, 0, t))
        draw.ellipse([152 - r, 76 - r, 152 + r, 76 + r], fill=SUN_GOLD + (fill_a,), outline=AMBER + (alpha,), width=3)
        r2 = lerp(2, 26, ease(min(1.0, t * 1.25)))
        a2 = int(lerp(210, 0, min(1.0, t * 1.25)))
        draw.ellipse([152 - r2, 76 - r2, 152 + r2, 76 + r2], outline=SUN_GOLD + (a2,), width=2)
        draw.ellipse([148, 72, 156, 80], fill=ORANGE + (255,), outline=WHITE + (255,), width=1)
        draw_cursor(draw, 152, 76, clicking=(i < 3))
        frames.append(img)

    save_gif(frames, "step1-spot.gif", duration_ms=85)


def make_step2_shadow_draw():
    frames = []
    # Draw Gore vertices one by one
    total_pts = len(GORE_POLY)
    for idx in range(total_pts):
        p_prev = GORE_POLY[idx - 1] if idx > 0 else (120, 18)
        p_curr = GORE_POLY[idx]
        for s in range(4):
            t = ease(s / 3.0)
            cx, cy = lerp(p_prev[0], p_curr[0], t), lerp(p_prev[1], p_curr[1], t)
            img = draw_base_map(zoom=1.0)
            draw = ImageDraw.Draw(img, "RGBA")
            placed = GORE_POLY[:idx]
            if placed:
                if len(placed) >= 2:
                    draw_dashed_poly(draw, placed, AMBER + (245,), width=2, close=False)
                draw.line([placed[-1], (cx, cy)], fill=SUN_GOLD + (190,), width=2)
                for vx, vy in placed:
                    draw.ellipse([vx - 3, vy - 3, vx + 3, vy + 3], fill=WHITE + (255,), outline=ORANGE + (255,), width=2)
            draw_cursor(draw, cx, cy, clicking=(s == 3))
            draw_badge(draw, "Draw Shadow Region")
            frames.append(img)

    # Close polygon and highlight
    for i in range(10):
        img = draw_base_map(zoom=1.0)
        draw = ImageDraw.Draw(img, "RGBA")
        draw.polygon(GORE_POLY, fill=AMBER + (48,))
        draw_dashed_poly(draw, GORE_POLY, ORANGE + (255,), width=2, close=True)
        for vx, vy in GORE_POLY:
            draw.ellipse([vx - 3, vy - 3, vx + 3, vy + 3], fill=WHITE + (255,), outline=ORANGE + (255,), width=2)
        draw_badge(draw, "Shadow Region Ready", accent=(22, 163, 74))
        frames.append(img)

    save_gif(frames, "step2-shadow-draw.gif", duration_ms=95)


def make_step3_geology_loop():
    frames = []
    house_poly = [(140, 64), (165, 64), (165, 84), (140, 84)]

    # Part 1: Magic Wand + Slider (0..21)
    for i in range(22):
        img = draw_base_map(zoom=1.08)
        draw = ImageDraw.Draw(img, "RGBA")
        # Canopy overlay tint
        draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (48,))
        draw_dashed_poly(draw, GORE_POLY, AMBER + (180,), width=1, close=True)
        draw_badge(draw, "1/2 Magic Wand + Slider")

        if i < 6:
            t = ease(i / 5.0)
            cx, cy = lerp(40, 152, t), lerp(30, 74, t)
            draw_cursor(draw, cx, cy, clicking=(i == 5))
        else:
            # Show slider at bottom expanding/refining selection
            st = ease((i - 6) / 10.0)
            grow = lerp(6, 0, st)
            sel = [(140 - grow, 64 - grow), (165 + grow, 64 - grow), (165 + grow, 84 + grow), (140 - grow, 84 + grow)]
            draw.polygon(sel, fill=SLATE_GEO + (150,), outline=WHITE + (240,), width=2)
            # Mini tolerance slider bar
            draw.rounded_rectangle([70, 134, 230, 156], radius=8, fill=(255, 255, 255, 238), outline=(203, 213, 225, 255))
            draw.line([(86, 145), (214, 145)], fill=(203, 213, 225, 255), width=3)
            kx = lerp(110, 186, st)
            draw.line([(86, 145), (kx, 145)], fill=ORANGE + (255,), width=3)
            draw.ellipse([kx - 5, 140, kx + 5, 150], fill=ORANGE + (255,), outline=WHITE + (255,), width=1)
            draw_cursor(draw, kx, 145, clicking=(6 <= i <= 16))
        frames.append(img)

    # Part 2: Shape Builder (22..43)
    for idx in range(len(house_poly)):
        p_prev = house_poly[idx - 1] if idx > 0 else (110, 48)
        p_curr = house_poly[idx]
        for s in range(4):
            t = ease(s / 3.0)
            cx, cy = lerp(p_prev[0], p_curr[0], t), lerp(p_prev[1], p_curr[1], t)
            img = draw_base_map(zoom=1.08)
            draw = ImageDraw.Draw(img, "RGBA")
            draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (48,))
            draw_badge(draw, "2/2 Shape Builder")
            placed = house_poly[:idx]
            if placed:
                if len(placed) >= 2:
                    draw.line(placed, fill=SLATE_GEO + (255,), width=2)
                draw.line([placed[-1], (cx, cy)], fill=WHITE + (220,), width=2)
                for vx, vy in placed:
                    draw.ellipse([vx - 3, vy - 3, vx + 3, vy + 3], fill=WHITE + (255,), outline=SLATE_GEO + (255,), width=2)
            draw_cursor(draw, cx, cy, clicking=(s == 3))
            frames.append(img)

    for _ in range(7):
        img = draw_base_map(zoom=1.08)
        draw = ImageDraw.Draw(img, "RGBA")
        draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (48,))
        draw.polygon(house_poly, fill=SLATE_GEO + (175,), outline=WHITE + (240,), width=2)
        draw_badge(draw, "2/2 Shape Builder", accent=SLATE_GEO)
        frames.append(img)

    save_gif(frames, "step3-geology-loop.gif", duration_ms=95)


def make_step4_already_cleared_loop():
    frames = []
    TEAL = (20, 184, 166)
    yard_poly = [(122, 48), (182, 52), (186, 94), (118, 92)]
    house_poly = [(140, 64), (165, 64), (165, 84), (140, 84)]

    # Part 1: Magic Wand + Slider marking outdated yard canopy around house (0..21)
    for i in range(22):
        img = draw_base_map(zoom=1.08)
        draw = ImageDraw.Draw(img, "RGBA")
        draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (50,))
        draw.polygon(house_poly, fill=SLATE_GEO + (185,), outline=WHITE + (200,), width=1)
        draw_badge(draw, "1/2 Magic Wand + Slider", accent=TEAL)

        if i < 5:
            t = ease(i / 4.0)
            cx, cy = lerp(44, 134, t), lerp(30, 74, t)
            draw_cursor(draw, cx, cy, clicking=(i == 4))
        else:
            st = ease((i - 5) / 10.0)
            grow = lerp(-8, 4, st)
            sel = [(122 - grow, 48 - grow), (182 + grow, 52 - grow), (186 + grow, 94 + grow), (118 - grow, 92 + grow)]
            draw.polygon(sel, fill=TEAL + (105,), outline=WHITE + (235,), width=2)
            draw.polygon(house_poly, fill=SLATE_GEO + (210,), outline=WHITE + (220,), width=1)
            draw.rounded_rectangle([70, 134, 230, 156], radius=8, fill=(255, 255, 255, 238), outline=(203, 213, 225, 255))
            draw.line([(86, 145), (214, 145)], fill=(203, 213, 225, 255), width=3)
            kx = lerp(104, 190, st)
            draw.line([(86, 145), (kx, 145)], fill=TEAL + (255,), width=3)
            draw.ellipse([kx - 5, 140, kx + 5, 150], fill=TEAL + (255,), outline=WHITE + (255,), width=1)
            draw_cursor(draw, kx, 145, clicking=(5 <= i <= 15))
        frames.append(img)

    # Part 2: Shape Builder drawing pre-cleared yard polygon (22..43)
    for idx in range(len(yard_poly)):
        p_prev = yard_poly[idx - 1] if idx > 0 else (96, 36)
        p_curr = yard_poly[idx]
        for s in range(4):
            t = ease(s / 3.0)
            cx, cy = lerp(p_prev[0], p_curr[0], t), lerp(p_prev[1], p_curr[1], t)
            img = draw_base_map(zoom=1.08)
            draw = ImageDraw.Draw(img, "RGBA")
            draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (50,))
            draw.polygon(house_poly, fill=SLATE_GEO + (185,), outline=WHITE + (200,), width=1)
            draw_badge(draw, "2/2 Shape Builder", accent=TEAL)
            placed = yard_poly[:idx]
            if placed:
                if len(placed) >= 2:
                    draw.line(placed, fill=TEAL + (255,), width=2)
                draw.line([placed[-1], (cx, cy)], fill=WHITE + (220,), width=2)
                for vx, vy in placed:
                    draw.ellipse([vx - 3, vy - 3, vx + 3, vy + 3], fill=WHITE + (255,), outline=TEAL + (255,), width=2)
            draw_cursor(draw, cx, cy, clicking=(s == 3))
            frames.append(img)

    for _ in range(7):
        img = draw_base_map(zoom=1.08)
        draw = ImageDraw.Draw(img, "RGBA")
        draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (50,))
        draw.polygon(yard_poly, fill=TEAL + (115,), outline=WHITE + (235,), width=2)
        draw.polygon(house_poly, fill=SLATE_GEO + (210,), outline=WHITE + (220,), width=1)
        draw_badge(draw, "Already Cleared ($0)", accent=TEAL)
        frames.append(img)

    save_gif(frames, "step4-already-cleared-loop.gif", duration_ms=95)


def make_step4_canopy_loop():
    frames = []
    clear_poly = [(112, 88), (164, 92), (160, 124), (108, 120)]

    # Part 1: Magic Wand + Slider (0..22)
    for i in range(23):
        img = draw_base_map(zoom=1.05)
        draw = ImageDraw.Draw(img, "RGBA")
        if i < 4:
            # Solar potential heatmap
            draw.polygon(GORE_POLY, fill=(245, 158, 11, 85))
            draw.polygon(clear_poly, fill=(59, 130, 246, 130))  # shaded blue patch
            draw_badge(draw, "1/2 Magic Wand + Slider")
            draw_cursor(draw, lerp(50, 136, ease(i / 3.0)), lerp(32, 106, ease(i / 3.0)))
        elif i < 16:
            # Canopy view + wand slider
            draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (55,))
            st = ease((i - 4) / 10.0)
            grow = lerp(-6, 4, st)
            sel = [(112 - grow, 88 - grow), (164 + grow, 92 - grow), (160 + grow, 124 + grow), (108 - grow, 120 + grow)]
            draw.polygon(sel, fill=RED_CLEAR + (120,), outline=WHITE + (230,), width=2)
            draw.rounded_rectangle([70, 134, 230, 156], radius=8, fill=(255, 255, 255, 238), outline=(203, 213, 225, 255))
            draw.line([(86, 145), (214, 145)], fill=(203, 213, 225, 255), width=3)
            kx = lerp(104, 192, st)
            draw.line([(86, 145), (kx, 145)], fill=RED_CLEAR + (255,), width=3)
            draw.ellipse([kx - 5, 140, kx + 5, 150], fill=RED_CLEAR + (255,), outline=WHITE + (255,), width=1)
            draw_badge(draw, "1/2 Magic Wand + Slider")
            draw_cursor(draw, kx, 145, clicking=True)
        else:
            # Solar potential brightened!
            draw.polygon(GORE_POLY, fill=(245, 158, 11, 95))
            draw.polygon(clear_poly, fill=(250, 204, 21, 165), outline=RED_CLEAR + (210,), width=2)
            draw_badge(draw, "Solar Potential Boosted!", accent=AMBER)
        frames.append(img)

    # Part 2: Shape Builder (23..44)
    for idx in range(len(clear_poly)):
        p_prev = clear_poly[idx - 1] if idx > 0 else (84, 72)
        p_curr = clear_poly[idx]
        for s in range(4):
            t = ease(s / 3.0)
            cx, cy = lerp(p_prev[0], p_curr[0], t), lerp(p_prev[1], p_curr[1], t)
            img = draw_base_map(zoom=1.05)
            draw = ImageDraw.Draw(img, "RGBA")
            draw.polygon(GORE_POLY, fill=CANOPY_GREEN + (55,))
            draw_badge(draw, "2/2 Shape Builder")
            placed = clear_poly[:idx]
            if placed:
                if len(placed) >= 2:
                    draw.line(placed, fill=RED_CLEAR + (255,), width=2)
                draw.line([placed[-1], (cx, cy)], fill=WHITE + (220,), width=2)
                for vx, vy in placed:
                    draw.ellipse([vx - 3, vy - 3, vx + 3, vy + 3], fill=WHITE + (255,), outline=RED_CLEAR + (255,), width=2)
            draw_cursor(draw, cx, cy, clicking=(s == 3))
            frames.append(img)

    for _ in range(7):
        img = draw_base_map(zoom=1.05)
        draw = ImageDraw.Draw(img, "RGBA")
        draw.polygon(GORE_POLY, fill=(245, 158, 11, 95))
        draw.polygon(clear_poly, fill=(250, 204, 21, 165), outline=RED_CLEAR + (220,), width=2)
        draw_badge(draw, "2/2 Shape Builder", accent=RED_CLEAR)
        frames.append(img)

    save_gif(frames, "step4-canopy-loop.gif", duration_ms=95)


def make_step5_add_panels():
    frames = []
    panel_poly = [(118, 92), (168, 92), (168, 114), (118, 114)]
    BLUE_PANEL = (56, 189, 248)

    # Draw 4 vertices of panel area over warm solar potential
    for idx in range(len(panel_poly)):
        p_prev = panel_poly[idx - 1] if idx > 0 else (92, 74)
        p_curr = panel_poly[idx]
        for s in range(4):
            t = ease(s / 3.0)
            cx, cy = lerp(p_prev[0], p_curr[0], t), lerp(p_prev[1], p_curr[1], t)
            img = draw_base_map(zoom=1.08)
            draw = ImageDraw.Draw(img, "RGBA")
            draw.polygon(GORE_POLY, fill=(245, 158, 11, 88))
            draw_dashed_poly(draw, GORE_POLY, AMBER + (200,), width=1, close=True)
            draw_badge(draw, "Draw Panel Area", accent=BLUE_PANEL)
            placed = panel_poly[:idx]
            if placed:
                if len(placed) >= 2:
                    draw.line(placed, fill=BLUE_PANEL + (255,), width=2)
                draw.line([placed[-1], (cx, cy)], fill=WHITE + (220,), width=2)
                for vx, vy in placed:
                    draw.ellipse([vx - 3, vy - 3, vx + 3, vy + 3], fill=WHITE + (255,), outline=BLUE_PANEL + (255,), width=2)
            draw_cursor(draw, cx, cy, clicking=(s == 3))
            frames.append(img)

    # Render crisp panel rows inside polygon
    for _ in range(10):
        img = draw_base_map(zoom=1.08)
        draw = ImageDraw.Draw(img, "RGBA")
        draw.polygon(GORE_POLY, fill=(245, 158, 11, 88))
        draw_dashed_poly(draw, GORE_POLY, AMBER + (200,), width=1, close=True)
        draw.polygon(panel_poly, fill=(15, 23, 42, 175), outline=BLUE_PANEL + (255,), width=2)
        for row_y in (97, 105):
            for col_x in range(122, 162, 10):
                draw.rectangle([col_x, row_y, col_x + 8, row_y + 5], fill=(226, 232, 240, 235), outline=(51, 65, 85, 220))
        draw_badge(draw, "Panels Placed", accent=BLUE_PANEL)
        frames.append(img)

    save_gif(frames, "step5-add-panels.gif", duration_ms=95)


def make_step5_home_pin():
    frames = []
    for i in range(24):
        img = draw_base_map(zoom=1.08)
        draw = ImageDraw.Draw(img, "RGBA")
        draw_dashed_poly(draw, GORE_POLY, AMBER + (210,), width=2, close=True)
        draw_badge(draw, "Pin Your House")

        if i < 10:
            t = ease(i / 9.0)
            cx, cy = lerp(70, 152, t), lerp(128, 74, t)
            draw_cursor(draw, cx, cy, clicking=(i == 9))
        else:
            bounce = math.sin(min(1.0, (i - 10) / 5.0) * math.pi) * 6.0 if i < 15 else 0.0
            py = 74 - bounce
            draw.rounded_rectangle([128, py - 12, 176, py + 8], radius=9, fill=ORANGE + (255,), outline=WHITE + (255,), width=2)
            draw.text((138, py - 8), "Home", fill=WHITE + (255,), font=FONT_SM)
            draw_cursor(draw, 152, 74, clicking=(i == 10))
        frames.append(img)

    save_gif(frames, "step5-home-pin.gif", duration_ms=90)


def make_step6_zoom_view():
    frames = []
    for i in range(26):
        t = ease(min(1.0, i / 18.0))
        zoom = lerp(0.74, 1.12, t)
        pan_x = lerp(-24, 0, t)
        pan_y = lerp(14, -4, t)
        img = draw_base_map(zoom=zoom, pan_x=pan_x, pan_y=pan_y)
        draw = ImageDraw.Draw(img, "RGBA")
        cx, cy = W / 2.0, H / 2.0
        scaled_poly = [((x - cx) * zoom + cx + pan_x, (y - cy) * zoom + cy + pan_y) for x, y in GORE_POLY]
        draw_dashed_poly(draw, scaled_poly, AMBER + (220,), width=2, close=True)
        # Viewfinder corners
        m = 14
        col = WHITE + (190,)
        draw.line([(m, m + 12), (m, m), (m + 12, m)], fill=col, width=2)
        draw.line([(W - m - 12, m), (W - m, m), (W - m, m + 12)], fill=col, width=2)
        draw.line([(m, H - m - 12), (m, H - m), (m + 12, H - m)], fill=col, width=2)
        draw.line([(W - m - 12, H - m), (W - m, H - m), (W - m, H - m - 12)], fill=col, width=2)
        draw_badge(draw, "Frame Your View")
        frames.append(img)

    save_gif(frames, "step6-zoom-view.gif", duration_ms=90)


if __name__ == "__main__":
    make_step1_spot()
    make_step2_shadow_draw()
    make_step3_geology_loop()
    make_step4_already_cleared_loop()
    make_step4_canopy_loop()
    make_step5_add_panels()
    make_step5_home_pin()
    make_step6_zoom_view()
