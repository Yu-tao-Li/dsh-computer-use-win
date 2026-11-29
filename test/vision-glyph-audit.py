"""Opt-in model audit on eight held-out Windows symbols, in light and dark toolbars."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time

from PIL import Image, ImageDraw, ImageFont


# Microsoft Segoe MDL2 Assets glyph table. Accept synonyms before running the audit.
SYMBOLS = [
    ("search", 0xE721, r"search|magnif|find"),
    ("save", 0xE74E, r"\bsav(?:e|ing)|floppy"),
    ("settings", 0xE713, r"setting|gear|cog"),
    ("print", 0xE749, r"print"),
    ("delete", 0xE74D, r"delete|trash|recycle bin|garbage"),
    ("refresh", 0xE72C, r"refresh|reload"),
    ("play", 0xE768, r"\bplay"),
    ("pause", 0xE769, r"\bpause"),
]


def audit(parser, out, theme):
    dark = theme == "dark"
    fill, ink, border = ("#262626", "#ffffff", "#606060") if dark else ("#ffffff", "#161616", "#bdbdbd")
    image = Image.new("RGB", (510, 150), "#171717" if dark else "#f3f3f3")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(str(Path(os.environ["WINDIR"]) / "Fonts" / "segmdl2.ttf"), 24)
    rejections = {}
    for other, code in [("mail",0xE715),("camera",0xE722),("lock",0xE72E),("home",0xE80F),("calendar",0xE787)]:
        crop = Image.new("RGB",(48,44),fill)
        ImageDraw.Draw(crop).text((24,22),chr(code),anchor="mm",font=font,fill=ink)
        rejections[other] = parser.glyphs.match(crop)
    numeric_font = ImageFont.truetype(str(Path(os.environ["WINDIR"]) / "Fonts" / "segoeui.ttf"), 24)
    for digit in "0123456789":
        crop = Image.new("RGB", (48,44), fill)
        ImageDraw.Draw(crop).text((24,22),digit,anchor="mm",font=numeric_font,fill=ink)
        rejections[digit] = parser.glyphs.match(crop)
    assert not any(rejections.values()), rejections
    truth = {}
    for i, (name, code, _) in enumerate(reversed(SYMBOLS) if dark else SYMBOLS):
        x, y = 18 + 60 * i, 18
        draw.rectangle((x, y, x+47, y+43), fill=fill, outline=border)
        draw.text((x+24, y+22), chr(code), anchor="mm", font=font, fill=ink)
        truth[name] = (x, y, x+48, y+44)
    path = out / (theme+".png")
    image.save(path)
    start = time.monotonic()
    candidates = parser.parse(image)
    elapsed = round(time.monotonic()-start, 3)
    checks = {}
    for name, _, pattern in SYMBOLS:
        matches = [c for c in candidates if re.search(pattern,c["label"],re.IGNORECASE)]
        left, top, right, bottom = truth[name]
        centers = [((c["box"][0]+c["box"][2])/2, (c["box"][1]+c["box"][3])/2) for c in matches]
        correct = len(centers)==1 and left <= centers[0][0] < right and top <= centers[0][1] < bottom
        checks[name] = dict(success=correct, matched=[c["label"] for c in matches])
    return dict(theme=theme, seconds=elapsed, correct=sum(v["success"] for v in checks.values()), checks=checks, outOfVocabulary=rejections,
                candidates=[{"label":c["label"],"labelSource":c["labelSource"],"box":c["box"]} for c in candidates])


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("output",type=Path)
    args = ap.parse_args()
    args.output.mkdir(parents=True,exist_ok=True)
    source = Path(__file__).resolve().parents[1] / "scripts" / "visual-controls.py"
    sys.path.insert(0, str(source.parent))
    spec = importlib.util.spec_from_file_location("wcu_parser", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    parser = module.Parser(Path(os.environ["WCU_VISION_MODELS"]) if os.environ.get("WCU_VISION_MODELS") else None)
    results = [audit(parser, args.output, theme) for theme in ("light","dark")]
    (args.output / "results.json").write_text(json.dumps(results,indent=2),encoding="utf-8")
    for row in results:
        print(f"{row['theme']}: {row['correct']}/{len(SYMBOLS)}, {row['seconds']} s")
        assert row["correct"] == len(SYMBOLS), row["checks"]
        recognized = {c["label"].lower() for c in row["candidates"] if c["labelSource"] == "windowsGlyph"}
        assert recognized.issuperset(name for name, _, _ in SYMBOLS), recognized


if __name__ == "__main__":
    main()
