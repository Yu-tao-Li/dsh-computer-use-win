"""Recognize a small vocabulary of monochrome Segoe Fluent / MDL2 glyphs from local fonts."""
import io
from pathlib import Path
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFont


# Windows glyph names describe the symbol. An application may assign a different action.
GLYPHS = {
    0xE70F: "Edit", 0xE710: "Add", 0xE711: "Cancel", 0xE712: "More", 0xE713: "Settings",
    0xE721: "Search", 0xE72A: "Forward", 0xE72B: "Back", 0xE72C: "Refresh",
    0xE749: "Print", 0xE74D: "Delete", 0xE74E: "Save", 0xE768: "Play", 0xE769: "Pause",
    0xE77F: "Paste", 0xE7A6: "Redo", 0xE7A7: "Undo", 0xE892: "Previous", 0xE893: "Next",
    0xE8C6: "Cut", 0xE8C8: "Copy",
}

# Prefer Windows 11 Segoe Fluent Icons alongside Windows 10 Segoe MDL2 Assets.
FONT_FILENAMES = ("SegoeIcons.ttf", "segmdl2.ttf")
FONT_SIZES = (16, 20, 24, 32, 48)
MAX_CROP_SIDE = 256


def _default_font_dirs():
    dirs = []
    windir = os.environ.get("WINDIR") or os.environ.get("SystemRoot")
    if windir:
        dirs.append(Path(windir) / "Fonts")
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        dirs.append(Path(local_app_data) / "Microsoft" / "Windows" / "Fonts")
    return dirs


def _load_glyph_fonts(font_dirs=None):
    dirs = [Path(d) for d in font_dirs] if font_dirs is not None else _default_font_dirs()
    loaded_fonts = []
    loaded_names = []
    for filename in FONT_FILENAMES:
        for directory in dirs:
            if not directory:
                continue
            candidate = directory / filename
            try:
                if not candidate.is_file():
                    continue
                font_bytes = candidate.read_bytes()
                # Load from in-memory bytes so Pillow never silently falls back to a basename lookup elsewhere.
                family_fonts = [ImageFont.truetype(io.BytesIO(font_bytes), size) for size in FONT_SIZES]
            except OSError:
                continue
            loaded_fonts.extend(family_fonts)
            loaded_names.append(filename)
            break
    return loaded_fonts, tuple(loaded_names)


def normalized(mask):
    box = mask.getbbox()
    if not box or min(box[2]-box[0], box[3]-box[1]) < 3:
        return None
    shape = mask.crop(box)
    scale = 38 / max(shape.size)
    shape = shape.resize(tuple(max(1, round(n*scale)) for n in shape.size), Image.Resampling.BILINEAR)
    square = Image.new("L", (40, 40))
    square.paste(shape, ((40-shape.width)//2, (40-shape.height)//2))
    return np.asarray(square, dtype=np.float32) / 255


def shape_variants(mask):
    yield mask
    # A button outline can surround the symbol. Remove only material connected
    # to the crop boundary, retaining the full variant for tightly cropped icons.
    inner = mask.copy()
    for x in range(inner.width):
        for y in (0, inner.height-1):
            if inner.getpixel((x,y)):
                ImageDraw.floodfill(inner, (x,y), 0)
    for y in range(inner.height):
        for x in (0, inner.width-1):
            if inner.getpixel((x,y)):
                ImageDraw.floodfill(inner, (x,y), 0)
    if inner.getbbox() != mask.getbbox():
        yield inner


class WindowsGlyphs:
    def __init__(self, font_dirs=None):
        self.templates = None
        self.template_valid = None
        self.loaded_fonts = ()
        self.labels = list(GLYPHS.values())
        fonts, loaded_names = _load_glyph_fonts(font_dirs=font_dirs)
        if not fonts:
            return
        templates = []
        valid_rows = []
        for code in GLYPHS:
            variants = []
            valid_cols = []
            for font in fonts:
                canvas = Image.new("L", (96, 96))
                try:
                    ImageDraw.Draw(canvas).text((48, 48), chr(code), fill=255, font=font, anchor="mm")
                except OSError:
                    variants.append(np.zeros((40, 40), dtype=np.float32))
                    valid_cols.append(False)
                    continue
                variant = normalized(canvas.point(lambda p: 255 if p >= 112 else 0))
                if variant is not None:
                    variants.append(variant)
                    valid_cols.append(True)
                else:
                    variants.append(np.zeros((40, 40), dtype=np.float32))
                    valid_cols.append(False)
            templates.append(variants)
            valid_rows.append(valid_cols)
        valid_arr = np.asarray(valid_rows, dtype=bool)
        if not valid_arr.any():
            return
        self.templates = np.asarray(templates, dtype=np.float32)
        self.template_valid = valid_arr
        self.loaded_fonts = loaded_names

    def match(self, crop):
        if self.templates is None or min(crop.size) < 9 or max(crop.size) > MAX_CROP_SIDE:
            return None
        rgb = np.asarray(crop.convert("RGB"), dtype=np.int16)
        bg = np.median(rgb.reshape(-1, 3), axis=0)
        delta = np.max(np.abs(rgb - bg), axis=2)
        if delta.max() < 35 or np.mean(delta <= 16) < 0.5:
            return None
        scores = np.zeros(len(self.labels), dtype=np.float32)
        # GDI and FreeType antialias thin ends differently. Sample both the core
        # strokes and the lighter edge, keeping the same strict overlap requirement.
        for threshold in (0.32, 0.45, 0.60):
            mask = Image.fromarray((delta >= max(24, delta.max() * threshold)).astype(np.uint8) * 255)
            for variant in shape_variants(mask):
                target = normalized(variant)
                if target is None:
                    continue
                overlap = np.minimum(self.templates, target).sum(axis=(2, 3))
                union = np.maximum(self.templates, target).sum(axis=(2, 3))
                iou = np.divide(
                    overlap,
                    union,
                    out=np.zeros_like(overlap),
                    where=(union > 0) & self.template_valid,
                )
                scores = np.maximum(scores, iou.max(axis=1))
        runner_up, best = np.argsort(scores)[-2:]
        margin = scores[best] - scores[runner_up]
        # Windows scales some GDI icons before capture. The stroke edges then
        # match less closely, but the next-best outline must be clearly worse.
        if (scores[best] >= 0.82 and margin >= 0.08) or (scores[best] >= 0.75 and margin >= 0.30):
            return self.labels[best]
        return None
