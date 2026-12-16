"""Local OmniParser worker. Window images arrive on stdio; --prepare creates an offline model directory."""
import base64
import contextlib
import io
import argparse
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import ModuleType

MODEL = "microsoft/OmniParser-v2.0"
REVISION = "f55d0750e5b94db2125ef0b45b0fa4a85ddc59b4"
FLORENCE = "microsoft/Florence-2-base-ft"
FLORENCE_REVISION = "f6c1a25888ffc1d945ee8a1a77ac833c7303d46e"
PREPARED_HASHES = {
    "detector.pt": "11c6cbb77f22569fab22d86c76407a83ec81ab89dbfe28279854822d6e3fb00c",
    "caption/model.safetensors": "01b934b0fe2d07b181e2d07752f16ae27c9d0ea88ddffe13a9a003aa9680f233",
    "caption/configuration_florence2.py": "653bafddc9651eaff1583a16db4a2bb27d33ec7d541dfab7201aaa4ecaa1cfbf",
    "caption/modeling_florence2.py": "5bb7aa72c6ba62e96e1bbae6bc1aaf7b4e8e28cdfc62e670de3d5b67eeab1fdf",
    "caption/processing_florence2.py": "4bd7158536cbf1c7891fc8efd94437d79fd09f07f539c7398fab8a885d7d8bca",
}


def verified_file(root, name):
    path = root / name
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    if digest != PREPARED_HASHES[name]:
        raise ValueError(f"Unexpected contents of {name}. Prepare the pinned model files again.")
    return path


def prepare(root):
    from huggingface_hub import hf_hub_download
    files = [(MODEL, REVISION, "icon_detect_v3/model.pt", "detector.pt")]
    for name in ("config.json", "generation_config.json", "model.safetensors", "LICENSE"):
        files.append((MODEL, REVISION, f"icon_caption/{name}", f"caption/{name}"))
    files.append((MODEL, REVISION, "icon_detect_v3/LICENSE", "detector-LICENSE"))
    for name in ("configuration_florence2.py", "modeling_florence2.py", "processing_florence2.py",
                 "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json", "vocab.json", "LICENSE"):
        target = "florence-LICENSE" if name == "LICENSE" else f"caption/{name}"
        files.append((FLORENCE, FLORENCE_REVISION, name, target))
    for repo, revision, name, target in files:
        source = hf_hub_download(repo, name, revision=revision, token=False)
        dest = root / target
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as handle:
            pending = Path(handle.name)
        try:
            shutil.copyfile(source, pending)
            os.replace(pending, dest)
        finally:
            pending.unlink(missing_ok=True)


def intersection(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def area(box):
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def border_fragment(box, parent):
    """A thin detection straddling one full edge of a larger control."""
    box_area = area(box)
    if box_area <= 0 or area(parent) <= 0 or intersection(box, parent) < 0.45 * box_area:
        return False
    for along, across in ((0, 1), (1, 0)):
        length = parent[along + 2] - parent[along]
        depth = parent[across + 2] - parent[across]
        if length <= 0 or depth <= 0:
            return False
        if (abs(box[along] - parent[along]) <= 0.15 * length and
                abs(box[along + 2] - parent[along + 2]) <= 0.15 * length and
                box[across + 2] - box[across] <= 0.28 * depth):
            center = (box[across] + box[across + 2]) / 2
            if min(abs(center - parent[across]), abs(center - parent[across + 2])) <= 0.15 * depth:
                return True
    return False


def crop_region(image, region):
    """Crop an image by normalized [left, top, right, bottom] fractions, matching Node buildVisualRegionClip."""
    if not isinstance(region, (list, tuple)) or len(region) != 4:
        raise ValueError("Invalid window crop")
    if not all(isinstance(v, (float, int)) and not isinstance(v, bool) and math.isfinite(v) and 0 <= v <= 1 for v in region):
        raise ValueError("Invalid window crop")
    if region[0] >= region[2] or region[1] >= region[3]:
        raise ValueError("Empty window crop")
    width, height = image.size
    left = max(0, min(width, math.floor(width * region[0])))
    top = max(0, min(height, math.floor(height * region[1])))
    right = max(left, min(width, math.ceil(width * region[2])))
    bottom = max(top, min(height, math.ceil(height * region[3])))
    if left >= right or top >= bottom:
        raise ValueError("Empty window crop")
    return image.crop((left, top, right, bottom))


def _normalize_rel_box(box, width, height):
    if not isinstance(box, (list, tuple)) or len(box) != 4:
        return None
    if not all(isinstance(v, (float, int)) and not isinstance(v, bool) and math.isfinite(v) for v in box):
        return None
    x1 = max(0.0, min(float(width), float(box[0]) * width))
    y1 = max(0.0, min(float(height), float(box[1]) * height))
    x2 = max(0.0, min(float(width), float(box[2]) * width))
    y2 = max(0.0, min(float(height), float(box[3]) * height))
    if x2 <= x1 or y2 <= y1:
        return None
    return (x1, y1, x2, y2)


def _import_windows_glyphs():
    try:
        from vision_glyphs import WindowsGlyphs
        return WindowsGlyphs
    except ImportError:
        script_dir = str(Path(__file__).resolve().parent)
        if script_dir not in sys.path:
            sys.path.insert(0, script_dir)
        from vision_glyphs import WindowsGlyphs
        return WindowsGlyphs


def signature(image, box):
    # Match the native pre-click check, including four pixels of surrounding context.
    left, top, right, bottom = box
    left, top = max(0, left - 4), max(0, top - 4)
    right, bottom = min(image.width, right + 4), min(image.height, bottom + 4)
    dx = max(1, math.ceil((right - left) / 64))
    dy = max(1, math.ceil((bottom - top) / 64))
    pixels = image.load()
    rgb = bytearray()
    for y in range(top, bottom, dy):
        for x in range(left, right, dx):
            rgb.extend(pixels[x, y])
    return hashlib.sha256(rgb).hexdigest()


class Parser:
    def __init__(self, root=None):
        import torch
        WindowsGlyphs = _import_windows_glyphs()
        self.root = root
        device = os.getenv("WCU_VISION_DEVICE", "auto")
        self.device = ("cuda" if torch.cuda.is_available() else "cpu") if device == "auto" else device
        if self.device not in ("cpu", "cuda"):
            raise ValueError("WCU_VISION_DEVICE must be auto, cpu or cuda")
        if self.device == "cpu":
            torch.set_num_threads(min(4, torch.get_num_threads()))
        if root is None:
            from huggingface_hub import hf_hub_download
            weights = hf_hub_download(MODEL, "icon_detect_v3/model.pt", revision=REVISION, token=False)
        else:
            weights = str(verified_file(root, "detector.pt"))
        self.detector = torch.jit.load(weights, map_location=self.device).eval()
        self.captioner = None
        self.glyphs = WindowsGlyphs()
        self.last_frame = None
        self.last_boxes = []
        self.labels = {}

    def detect(self, image):
        import torch
        from PIL import Image
        import numpy as np
        from torchvision.ops import nms
        side = 1280
        scale = side / max(image.size)
        scaled_w = max(1, round(image.width * scale))
        scaled_h = max(1, round(image.height * scale))
        scaled = image.resize((scaled_w, scaled_h), Image.Resampling.BILINEAR)
        scale_x = scaled_w / image.width
        scale_y = scaled_h / image.height
        canvas = Image.new("RGB", (side, side), (114, 114, 114))
        canvas.paste(scaled)
        batch = torch.from_numpy(np.array(canvas)).permute(2, 0, 1)[None].to(self.device).float() / 255
        with torch.inference_mode(), torch.jit.optimized_execution(False):
            heads = self.detector(batch)
            boxes, scores = [], []
            for i, stride in enumerate((8, 16, 32)):
                score = heads[2 * i][0, 0].sigmoid()
                gy, gx = torch.meshgrid(*(torch.arange(n, device=self.device) + 0.5 for n in score.shape), indexing="ij")
                left, top, right, bottom = heads[2 * i + 1][0]
                box = torch.stack(
                    (
                        (gx - left) * stride / scale_x,
                        (gy - top) * stride / scale_y,
                        (gx + right) * stride / scale_x,
                        (gy + bottom) * stride / scale_y,
                    ),
                    dim=-1,
                )
                keep = score > 0.05
                boxes.append(box[keep])
                scores.append(score[keep])
            boxes, scores = torch.cat(boxes), torch.cat(scores)
            if boxes.numel() == 0:
                return []
            indices = nms(boxes, scores, 0.45)
            result = []
            for coords in boxes[indices].round().int().cpu().tolist():
                x1, y1, x2, y2 = coords
                box = [max(0, x1), max(0, y1), min(image.width, x2), min(image.height, y2)]
                if box[2] - box[0] >= 4 and box[3] - box[1] >= 4:
                    result.append(box)
            return result

    def describe(self, images):
        import torch
        from PIL import Image
        if self.captioner is None and self.root is None:
            from huggingface_hub import hf_hub_download
            from transformers import AutoModelForCausalLM, AutoProcessor
            processor_revision = "5ca5edf5bd017b9919c05d08aebef5e4c7ac3bac"
            self.processor = AutoProcessor.from_pretrained("microsoft/Florence-2-base", revision=processor_revision,
                code_revision=processor_revision, trust_remote_code=True, token=False)
            for name in ("config.json", "generation_config.json", "model.safetensors"):
                weights = hf_hub_download(MODEL, "icon_caption/" + name, revision=REVISION, token=False)
            dtype = torch.float16 if self.device == "cuda" else torch.float32
            self.captioner = AutoModelForCausalLM.from_pretrained(str(Path(weights).parent), code_revision=FLORENCE_REVISION,
                use_safetensors=True, trust_remote_code=True, torch_dtype=dtype, attn_implementation="eager", token=False
            ).eval().to(self.device)
        if self.captioner is None:
            from transformers import BartTokenizerFast, CLIPImageProcessor
            folder = self.root / "caption"
            for name in PREPARED_HASHES:
                if name.startswith("caption/"):
                    verified_file(self.root, name)
            # Only the three verified modules participate in Florence's relative imports.
            namespace = "_wcu_florence"
            package = ModuleType(namespace)
            package.__path__ = [str(folder)]
            sys.modules[namespace] = package
            config_type = importlib.import_module(namespace + ".configuration_florence2").Florence2Config
            model_type = importlib.import_module(namespace + ".modeling_florence2").Florence2ForConditionalGeneration
            processor_type = importlib.import_module(namespace + ".processing_florence2").Florence2Processor
            config = config_type.from_pretrained(folder, local_files_only=True)
            dtype = torch.float16 if self.device == "cuda" else torch.float32
            self.captioner = model_type.from_pretrained(folder, config=config, use_safetensors=True, torch_dtype=dtype,
                                                         attn_implementation="eager", local_files_only=True).eval().to(self.device)
            self.processor = processor_type(image_processor=CLIPImageProcessor.from_pretrained(folder, local_files_only=True),
                                            tokenizer=BartTokenizerFast.from_pretrained(folder, local_files_only=True))
        with torch.inference_mode():
            crops = [im.resize((64, 64), Image.Resampling.BILINEAR) for im in images]
            data = self.processor(text=["<CAPTION>"] * len(crops), images=crops, do_resize=False, return_tensors="pt")
            ids = self.captioner.generate(input_ids=data.input_ids.to(self.device),
                                          pixel_values=data.pixel_values.to(self.device, self.captioner.dtype),
                                          max_new_tokens=20, num_beams=1, do_sample=False)
            return self.processor.batch_decode(ids, skip_special_tokens=True)

    def parse(self, image, controls=(), words=()):
        if image.width <= 0 or image.height <= 0:
            return []
        # The caller supplies known boxes in fractions of this crop; drop degenerate boxes to avoid divide-by-zero.
        norm_controls = []
        for box in controls:
            rect = _normalize_rel_box(box, image.width, image.height)
            if rect is not None:
                norm_controls.append(rect)
        controls = norm_controls
        norm_words = []
        for w in words:
            if not isinstance(w, dict) or not isinstance(w.get("text"), str):
                continue
            rect = _normalize_rel_box(w.get("box"), image.width, image.height)
            if rect is not None:
                norm_words.append({"text": w["text"], "box": rect})
        words = norm_words
        digest = (image.size, hashlib.sha256(image.tobytes()).digest())
        if self.last_frame != digest:
            # Single-colour patches carry no icon. Also drop group boxes around
            # multiple smaller detections (e.g. a toolbar around two buttons).
            boxes = [b for b in self.detect(image)[:192] if any(lo != hi for lo, hi in image.crop(b).getextrema())]
            boxes = [b for b in boxes if not any(border_fragment(b, parent) for parent in boxes)]
            self.last_boxes = [b for b in boxes if sum(area(s) < area(b) * 0.45 and
                               intersection(b, s) >= 0.95 * area(s) for s in boxes) < 2]
            self.last_frame = digest
        if len(self.labels) > 512:
            self.labels.clear()
        candidates, missing = [], {}
        for box in self.last_boxes:
            box_area = area(box)
            if box_area <= 0:
                continue
            cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
            if any((other[0] <= cx < other[2] and other[1] <= cy < other[3]) or border_fragment(box, other) or
                   (area(other) > 0 and intersection(box, other) >= 0.65 * min(box_area, area(other))
                    and 0.35 <= box_area / area(other) <= 2.8) for other in controls):
                continue
            text = [w["text"] for w in words if area(w["box"]) > 0 and intersection(box, w["box"]) >= 0.75 * area(w["box"])]
            digest = signature(image, box)
            # At 150% scaling Windows OCR can read the curved Undo symbol as
            # a lone "9". Keep real text unless the local font confirms a glyph.
            if len(text) == 1 and len(text[0].strip()) == 1:
                symbol = self.glyphs.match(image.crop(box))
                if symbol:
                    self.labels[digest] = (symbol, "windowsGlyph")
                    text = []
            entry = dict(box=box, signature=digest, label=" ".join(text)[:160], source="ocr" if text else "vision", labelSource="ocr")
            candidates.append(entry)
            if not text and digest not in self.labels and digest not in missing:
                crop = image.crop(box)
                symbol = self.glyphs.match(crop)
                if symbol:
                    self.labels[digest] = (symbol, "windowsGlyph")
                else:
                    missing[digest] = crop
            if len(candidates) == 48:
                break
        keys = list(missing)
        for start in range(0, len(keys), 4):
            batch = keys[start:start + 4]
            labels = self.describe([missing[k] for k in batch])
            self.labels.update((key, ((label.strip() or "unlabelled icon")[:160], "caption")) for key, label in zip(batch, labels))
        for c in candidates:
            if c["source"] == "vision":
                c["label"], c["labelSource"] = self.labels[c["signature"]]
        return candidates


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--prepare", type=Path)
    options = args.parse_args()
    if options.prepare:
        prepare(options.prepare)
        return
    parser = None
    for line in sys.stdin.buffer:
        try:
            with contextlib.redirect_stdout(sys.stderr):
                from PIL import Image
                req = json.loads(line)
                if parser is None:
                    root = os.environ.get("WCU_VISION_MODELS")
                    parser = Parser(Path(root).resolve() if root else None)
                with Image.open(io.BytesIO(base64.b64decode(req["image"], validate=True))) as source:
                    if source.format != "PNG" or source.width * source.height > 20_000_000:
                        raise ValueError("Expected a bounded window PNG")
                    image = source.convert("RGB")
                region = req.get("region")
                if region is not None:
                    image = crop_region(image, region)
                candidates = parser.parse(image, req.get("controls", []), req.get("words", []))
                controls = []
                for c in candidates:
                    bbox = [max(0.0, min(1.0, v / s)) for v, s in zip(c["box"], image.size * 2)]
                    if bbox[2] > bbox[0] and bbox[3] > bbox[1]:
                        controls.append({
                            "bbox": bbox,
                            "name": c["label"],
                            "source": c["source"],
                            "labelSource": c["labelSource"],
                        })
                response = {"controls": controls, "device": parser.device}
        except Exception as error:
            response = {"error": type(error).__name__ + ": " + str(error)[:500]}
        print(json.dumps(response, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
