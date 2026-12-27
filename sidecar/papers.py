"""Reading a question paper you drop in: a PDF, photos of one, or its text.

A Mac can already open any PDF (PDFKit), and `osascript` is on every one of
them, so a paper needs nothing installed. Elsewhere poppler's `pdftotext` and
`pdftoppm` do it. Most old papers are phone scans with no text in them: those,
and any page whose text is too thin to be the page, go to the model as pictures.
"""
from __future__ import annotations

import io
import json
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image, ImageOps

MOST_PAGES = 24
LONG_EDGE = 1600
ENOUGH_TEXT = 220  # characters on a page of a paper that has a real text layer

_PDFKIT = r"""
ObjC.import('PDFKit'); ObjC.import('AppKit');
function run(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (doc.isNil()) return JSON.stringify({error: 'unreadable'});
  if (doc.isLocked) return JSON.stringify({error: 'locked'});
  const pages = [], total = Number(doc.pageCount);
  for (let i = 0; i < Math.min(total, Number(argv[2])); i++) {
    const page = doc.pageAtIndex(i), box = page.boundsForBox($.kPDFDisplayBoxCropBox);
    const scale = Number(argv[3]) / Math.max(box.size.width, box.size.height);
    const image = page.thumbnailOfSizeForBox($.NSMakeSize(box.size.width * scale, box.size.height * scale), $.kPDFDisplayBoxCropBox);
    const jpeg = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation)
      .representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, $({}));
    jpeg.writeToFileAtomically(argv[1] + '/' + String(i + 1).padStart(3, '0') + '.jpg', true);
    pages.push(ObjC.unwrap(page.string) || '');
  }
  return JSON.stringify({total, pages});
}
"""


class Unreadable(ValueError):
    pass


@dataclass
class Paper:
    name: str
    text: str = ""
    pictures: list[bytes] = field(default_factory=list)  # JPEGs, for the pages with no usable text
    pages: int = 1
    left_out: int = 0  # pages past MOST_PAGES


def picture(data: bytes) -> bytes:
    """A photo as the model should see it: upright, and no bigger than it needs."""
    try:
        image = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    except Exception as e:  # noqa: BLE001 -- whatever Pillow cannot open
        raise Unreadable("That picture could not be opened. PNG, JPEG and WebP work.") from e
    image.thumbnail((LONG_EDGE, LONG_EDGE), Image.LANCZOS)
    out = io.BytesIO()
    image.save(out, "JPEG", quality=85)
    return out.getvalue()


def _pdf(data: bytes, name: str) -> Paper:
    with tempfile.TemporaryDirectory(prefix="margin-paper-") as tmp:
        src = Path(tmp) / "paper.pdf"
        src.write_bytes(data)
        out = Path(tmp) / "pages"
        out.mkdir()
        try:
            if sys.platform == "darwin":
                done = subprocess.run(["osascript", "-l", "JavaScript", "-e", _PDFKIT, str(src), str(out), str(MOST_PAGES), str(LONG_EDGE)],
                                      capture_output=True, text=True, timeout=120)
                read = json.loads(done.stdout or "{}")
                if read.get("error") == "locked":
                    raise Unreadable(f"{name} is locked with a password. Save a copy without one and add that.")
                if "pages" not in read:
                    raise Unreadable(f"{name} could not be opened as a PDF.")
                texts, total = read["pages"], read["total"]
            elif shutil.which("pdftoppm") and shutil.which("pdftotext"):
                last = ["-l", str(MOST_PAGES)]
                subprocess.run(["pdftoppm", "-jpeg", "-scale-to", str(LONG_EDGE), *last, str(src), str(out / "p")], check=True, capture_output=True, timeout=120)
                texts = subprocess.run(["pdftotext", "-layout", *last, str(src), "-"], check=True, capture_output=True, text=True, timeout=60).stdout.split("\f")
                total = len(list(out.glob("*.jpg")))
            else:
                raise Unreadable("Reading a PDF here needs poppler (pdftotext). Install it, or add photos of the paper.")
        except (subprocess.SubprocessError, json.JSONDecodeError) as e:
            raise Unreadable(f"{name} could not be opened as a PDF.") from e
        paper = Paper(name=name, pages=total, left_out=max(0, total - MOST_PAGES))
        for i, jpeg in enumerate(sorted(out.glob("*.jpg"))):
            text = (texts[i] if i < len(texts) else "").strip()
            if len(text) >= ENOUGH_TEXT:
                paper.text += f"\n\n[page {i + 1}]\n{text}"
            else:
                paper.pictures.append(jpeg.read_bytes())
        paper.text = paper.text.strip()
        return paper


def read(name: str, data: bytes) -> Paper:
    """Any file you drop in, ready for the model."""
    if data[:5] == b"%PDF-" or b"%PDF-" in data[:1024]:
        return _pdf(data, name)
    try:
        text = data.decode("utf-8")
        if text.strip() and "\x00" not in text:
            return Paper(name=name, text=text.strip()[:60_000])
    except UnicodeDecodeError:
        pass
    return Paper(name=name, pictures=[picture(data)])
