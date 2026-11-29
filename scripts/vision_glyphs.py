"""Recognize a small vocabulary of monochrome Segoe MDL2 Assets glyphs from local fonts."""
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
    def __init__(self):
        path = Path(os.environ.get("WINDIR", "")) / "Fonts" / "segmdl2.ttf"
        self.templates = None
        self.labels = list(GLYPHS.values())
        if not path.is_file():
            return
        try:
            fonts = [ImageFont.truetype(str(path), n) for n in (16, 20, 24, 32)]
        except OSError:
            return
        templates = []
        for code in GLYPHS:
            variants = []
            for font in fonts:
                canvas = Image.new("L", (64, 64))
                ImageDraw.Draw(canvas).text((32,32), chr(code), fill=255, font=font, anchor="mm")
                variant = normalized(canvas.point(lambda p: 255 if p >= 112 else 0))
                variants.append(variant if variant is not None else np.zeros((40, 40), dtype=np.float32))
            templates.append(variants)
        self.templates = np.asarray(templates, dtype=np.float32)

    def match(self, crop):
        if self.templates is None or min(crop.size) < 9 or max(crop.size) > 160:
            return None
        rgb = np.asarray(crop.convert("RGB"), dtype=np.int16)
        bg = np.median(rgb.reshape(-1,3), axis=0)
        delta = np.max(np.abs(rgb-bg), axis=2)
        if delta.max() < 35 or np.mean(delta <= 16) < 0.5:
            return None
        scores = np.zeros(len(self.labels))
        # GDI and FreeType antialias thin ends differently. Sample both the core
        # strokes and the lighter edge, keeping the same strict overlap requirement.
        for threshold in (0.32, 0.45, 0.60):
            mask = Image.fromarray((delta >= max(24, delta.max()*threshold)).astype(np.uint8)*255)
            for variant in shape_variants(mask):
                target = normalized(variant)
                if target is None:
                    continue
                overlap = np.minimum(self.templates, target).sum(axis=(2,3))
                union = np.maximum(self.templates, target).sum(axis=(2,3))
                scores = np.maximum(scores, (overlap/union).max(axis=1))
        runner_up, best = np.argsort(scores)[-2:]
        margin = scores[best] - scores[runner_up]
        # Windows scales some GDI icons before capture. The stroke edges then
        # match less closely, but the next-best outline must be clearly worse.
        if (scores[best] >= 0.82 and margin >= 0.08) or (scores[best] >= 0.75 and margin >= 0.30):
            return self.labels[best]
        return None
