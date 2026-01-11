import os
import io
import uuid
import json
import re
import math
import base64
import threading
import tempfile
from pathlib import Path
from typing import List, Optional, Dict, Any

import fitz  # PyMuPDF
from PIL import Image
from fastapi import FastAPI, UploadFile, File, HTTPException, Body
from fastapi.responses import FileResponse, Response, HTMLResponse, RedirectResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware

APP_TITLE = "PDF Editor v10.2.2 (Render all-in-one)"

DOCS_DIR = Path(tempfile.gettempdir()) / "pdf_editor_docs"
DOCS_DIR.mkdir(parents=True, exist_ok=True)

_LOCKS: Dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()

def _lock_for(doc_id: str) -> threading.Lock:
    with _LOCKS_GUARD:
        if doc_id not in _LOCKS:
            _LOCKS[doc_id] = threading.Lock()
        return _LOCKS[doc_id]

def _doc_path(doc_id: str) -> Path:
    return DOCS_DIR / f"{doc_id}.pdf"

def _assert_doc_exists(doc_id: str) -> Path:
    p = _doc_path(doc_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail="doc not found")
    return p

def _safe_replace(src: Path, dst: Path):
    # Atomic-ish replace
    tmp = dst.with_suffix(".pdf.tmp")
    if tmp.exists():
        try:
            tmp.unlink()
        except Exception:
            pass
    src.replace(tmp)
    tmp.replace(dst)

def _open_doc(doc_id: str) -> fitz.Document:
    p = _assert_doc_exists(doc_id)
    return fitz.open(p.as_posix())

def _save_doc(doc: fitz.Document, doc_id: str):
    # Save to temp then replace to avoid incremental save issues
    dst = _doc_path(doc_id)
    tmp_path = DOCS_DIR / f"{doc_id}.{uuid.uuid4().hex}.tmp.pdf"
    doc.save(tmp_path.as_posix(), garbage=4, deflate=True)
    doc.close()
    _safe_replace(tmp_path, dst)

def _rect_from_bbox(bbox: List[float]) -> fitz.Rect:
    if len(bbox) != 4:
        raise HTTPException(status_code=400, detail="bbox must have 4 numbers")
    x0, y0, x1, y1 = bbox
    return fitz.Rect(float(x0), float(y0), float(x1), float(y1))

def _hex_to_rgb01(hex_color: str):
    c = hex_color.strip()
    if c.startswith("#"):
        c = c[1:]
    if len(c) == 3:
        c = "".join([ch*2 for ch in c])
    if len(c) != 6:
        return (0,0,0)
    r = int(c[0:2], 16) / 255.0
    g = int(c[2:4], 16) / 255.0
    b = int(c[4:6], 16) / 255.0
    return (r,g,b)

def _rgb01_to_hex(rgb):
    r,g,b = rgb
    return "#{:02x}{:02x}{:02x}".format(
        max(0, min(255, int(round(r*255)))),
        max(0, min(255, int(round(g*255)))),
        max(0, min(255, int(round(b*255)))),
    )

def _guess_bg_color(page: fitz.Page) -> str:
    # Render tiny pixmap and sample corners
    zoom = 0.25
    mat = fitz.Matrix(zoom, zoom)
    pix = page.get_pixmap(matrix=mat, alpha=False)
    w, h = pix.width, pix.height
    samples = pix.samples  # bytes
    n = pix.n  # components
    if n < 3:
        return "#ffffff"
    def get_px(x, y):
        i = (y*w + x) * n
        return samples[i], samples[i+1], samples[i+2]
    pts = [(2,2), (w-3,2), (2,h-3), (w-3,h-3)]
    rs, gs, bs = 0,0,0
    for x,y in pts:
        r,g,b = get_px(max(0,min(w-1,x)), max(0,min(h-1,y)))
        rs += r; gs += g; bs += b
    rs /= len(pts); gs /= len(pts); bs /= len(pts)
    return "#{:02x}{:02x}{:02x}".format(int(rs), int(gs), int(bs))

def _dedupe_rects(rects: List[fitz.Rect], eps=1.5) -> List[fitz.Rect]:
    out: List[fitz.Rect] = []
    for r in rects:
        found = False
        for o in out:
            if abs(r.x0-o.x0) < eps and abs(r.y0-o.y0) < eps and abs(r.x1-o.x1) < eps and abs(r.y1-o.y1) < eps:
                found = True
                break
        if not found:
            out.append(r)
    return out

def _apply_redact(page: fitz.Page, rect: fitz.Rect, fill_rgb=(1,1,1)):
    # Add redaction and apply
    page.add_redact_annot(rect, fill=fill_rgb)
    try:
        # Prefer remove images under redaction if constant exists
        mode = getattr(fitz, "PDF_REDACT_IMAGE_REMOVE", None)
        if mode is None:
            page.apply_redactions()
        else:
            page.apply_redactions(images=mode)
    except Exception:
        page.apply_redactions()

FONT_MAP = {
    "Helvetica": "helv",
    "Times": "tiro",
    "Courier": "cour",
}

app = FastAPI(title=APP_TITLE)

# Same origin on Render, but allow basic CORS for safety if you later put landing elsewhere
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# -------------------- Static / Landing --------------------

BASE_DIR = Path(__file__).parent
STATIC_DIR = BASE_DIR / "static"
EDITOR_DIR = STATIC_DIR / "editor"

@app.get("/", response_class=HTMLResponse)
def home():
    return (STATIC_DIR / "index.html").read_text(encoding="utf-8")

@app.get("/editor")
def editor_redirect():
    return RedirectResponse(url="/editor/")

@app.get("/robots.txt")
def robots():
    p = STATIC_DIR / "robots.txt"
    return Response(p.read_bytes(), media_type="text/plain")

@app.get("/favicon.svg")
def favicon():
    p = STATIC_DIR / "favicon.svg"
    return Response(p.read_bytes(), media_type="image/svg+xml")

@app.get("/editor/", response_class=HTMLResponse)
def editor_home():
    return (EDITOR_DIR / "index.html").read_text(encoding="utf-8")

@app.get("/editor/styles.css")
def editor_css():
    p = EDITOR_DIR / "styles.css"
    return Response(p.read_bytes(), media_type="text/css")

@app.get("/editor/app.js")
def editor_js():
    p = EDITOR_DIR / "app.js"
    return Response(p.read_bytes(), media_type="application/javascript")

# -------------------- API --------------------

@app.get("/api/health")
def health():
    return {"ok": True, "title": APP_TITLE}

@app.post("/api/upload")
async def upload_pdf(file: UploadFile = File(...)):
    if not file.filename:
        raise HTTPException(status_code=400, detail="missing filename")
    data = await file.read()
    if not data or len(data) < 10:
        raise HTTPException(status_code=400, detail="empty file")

    doc_id = uuid.uuid4().hex
    path = _doc_path(doc_id)
    path.write_bytes(data)

    # Validate & get meta
    try:
        doc = fitz.open(path.as_posix())
        page_count = doc.page_count
        doc.close()
    except Exception as e:
        try:
            path.unlink()
        except Exception:
            pass
        raise HTTPException(status_code=400, detail=f"invalid pdf: {e}")

    return {"doc_id": doc_id, "page_count": page_count, "filename": file.filename}

@app.get("/api/doc/{doc_id}/meta")
def doc_meta(doc_id: str):
    _assert_doc_exists(doc_id)
    doc = _open_doc(doc_id)
    meta = {"doc_id": doc_id, "page_count": doc.page_count}
    doc.close()
    return meta

@app.get("/api/doc/{doc_id}/download")
def download_doc(doc_id: str):
    p = _assert_doc_exists(doc_id)
    return FileResponse(
        p.as_posix(),
        media_type="application/pdf",
        filename="edited.pdf",
        headers={"Cache-Control": "no-store"},
    )

@app.get("/api/doc/{doc_id}/page/{page_num}/render")
def render_page(doc_id: str, page_num: int, zoom: float = 1.6):
    p = _assert_doc_exists(doc_id)
    if page_num < 1:
        raise HTTPException(status_code=400, detail="page_num must be >= 1")
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=404, detail="page out of range")
        page = doc.load_page(page_num - 1)
        mat = fitz.Matrix(zoom, zoom)
        pix = page.get_pixmap(matrix=mat, alpha=False)
        img_bytes = pix.tobytes("png")
        doc.close()
    return Response(img_bytes, media_type="image/png", headers={"Cache-Control": "no-store"})

@app.get("/api/doc/{doc_id}/page/{page_num}/bg_color")
def bg_color(doc_id: str, page_num: int):
    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=404, detail="page out of range")
        page = doc.load_page(page_num - 1)
        color = _guess_bg_color(page)
        doc.close()
    return {"bg": color}

@app.get("/api/doc/{doc_id}/page/{page_num}/boxes")
def page_boxes(doc_id: str, page_num: int, text: bool = True, images: bool = True):
    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=404, detail="page out of range")
        page = doc.load_page(page_num - 1)

        boxes: List[Dict[str, Any]] = []
        if text:
            d = page.get_text("dict")
            for b in d.get("blocks", []):
                if b.get("type") != 0:
                    continue
                for line in b.get("lines", []):
                    lb = line.get("bbox")
                    spans = line.get("spans", [])
                    txt = "".join([s.get("text","") for s in spans]).strip()
                    if not txt:
                        continue
                    # Use first span as style hint
                    s0 = spans[0] if spans else {}
                    boxes.append({
                        "id": uuid.uuid4().hex,
                        "type": "text",
                        "bbox": [float(lb[0]), float(lb[1]), float(lb[2]), float(lb[3])],
                        "text": txt,
                        "font": s0.get("font"),
                        "size": s0.get("size"),
                    })

        if images:
            rects: List[fitz.Rect] = []

            # Method A: text dict blocks of type 1
            d = page.get_text("dict")
            for b in d.get("blocks", []):
                if b.get("type") == 1:
                    bb = b.get("bbox")
                    if bb:
                        rects.append(fitz.Rect(bb))

            # Method B: xrefs + rects
            try:
                for img in page.get_images(full=True):
                    xref = img[0]
                    for r in page.get_image_rects(xref):
                        rects.append(r)
            except Exception:
                pass

            rects = _dedupe_rects(rects)
            for r in rects:
                boxes.append({
                    "id": uuid.uuid4().hex,
                    "type": "image",
                    "bbox": [float(r.x0), float(r.y0), float(r.x1), float(r.y1)],
                })

        doc.close()

    return {"boxes": boxes}

@app.post("/api/doc/{doc_id}/page/{page_num}/delete_bbox")
def delete_bbox(doc_id: str, page_num: int, payload: Dict[str, Any] = Body(...)):
    bbox = payload.get("bbox")
    if not bbox:
        raise HTTPException(status_code=400, detail="missing bbox")
    rect = _rect_from_bbox(bbox)

    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=404, detail="page out of range")
        page = doc.load_page(page_num - 1)
        _apply_redact(page, rect)
        _save_doc(doc, doc_id)

    return {"ok": True}

@app.post("/api/doc/{doc_id}/page/{page_num}/apply_richtext")
def apply_richtext(doc_id: str, page_num: int, payload: Dict[str, Any] = Body(...)):
    """
    Apply formatted text by either:
      - inserting an HTML-rendered PNG (png_data_url), or
      - inserting plain text (text) using a single style
    Always supports redaction under bbox.
    """
    bbox = payload.get("bbox")
    if not bbox:
        raise HTTPException(status_code=400, detail="missing bbox")
    rect = _rect_from_bbox(bbox)

    redact = bool(payload.get("redact", True))
    png_data_url = payload.get("png_data_url")
    text_val = payload.get("text", "")

    style = payload.get("style") or {}
    font_ui = style.get("font", "Helvetica")
    fontname = FONT_MAP.get(font_ui, "helv")
    fontsize = float(style.get("size", 14))
    color_hex = style.get("color", "#000000")
    color = _hex_to_rgb01(color_hex)
    align = int(style.get("align", 0))  # 0 left, 1 center, 2 right, 3 justify (PyMuPDF)

    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=404, detail="page out of range")
        page = doc.load_page(page_num - 1)

        if redact:
            _apply_redact(page, rect)

        if png_data_url:
            # data:image/png;base64,....
            try:
                b64 = png_data_url.split(",", 1)[1]
                img_bytes = base64.b64decode(b64)
            except Exception as e:
                doc.close()
                raise HTTPException(status_code=400, detail=f"bad png_data_url: {e}")

            page.insert_image(rect, stream=img_bytes, keep_proportion=False)
        else:
            if not isinstance(text_val, str) or not text_val.strip():
                doc.close()
                raise HTTPException(status_code=400, detail="missing text (or png_data_url)")
            page.insert_textbox(
                rect,
                text_val,
                fontname=fontname,
                fontsize=fontsize,
                color=color,
                align=align,
            )

        _save_doc(doc, doc_id)

    return {"ok": True}

@app.post("/api/doc/{doc_id}/page/{page_num}/apply_image")
async def apply_image(
    doc_id: str,
    page_num: int,
    bbox: str,
    redact: bool = True,
    redact_bbox: Optional[str] = None,
    fill: str = "#ffffff",
    file: UploadFile = File(...),
):
    """Insert or replace an image in a region.
    - bbox: JSON list [x0,y0,x1,y1] for insertion.
    - If redact is True, redacts bbox (or redact_bbox if provided) using fill color.
    - Converts input image to PNG for broad format support.
    """
    try:
        bb = json.loads(bbox)
    except Exception:
        raise HTTPException(status_code=400, detail="bbox must be JSON list")
    rect = _rect_from_bbox(bb)

    redact_rect = None
    if redact and redact_bbox:
        try:
            rb = json.loads(redact_bbox)
            redact_rect = _rect_from_bbox(rb)
        except Exception:
            raise HTTPException(status_code=400, detail="redact_bbox must be JSON list")
    elif redact:
        redact_rect = rect

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="empty image")

    # Convert to PNG for reliable insertion
    try:
        img = Image.open(io.BytesIO(data))
        img = img.convert("RGBA")
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        png_bytes = buf.getvalue()
    except Exception:
        png_bytes = data

    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=404, detail="page out of range")
        page = doc.load_page(page_num - 1)

        if redact_rect is not None:
            fill_rgb = _hex_to_rgb01(fill)
            _apply_redact(page, redact_rect, fill_rgb=fill_rgb)

        page.insert_image(rect, stream=png_bytes, keep_proportion=False)
        _save_doc(doc, doc_id)

    return {"ok": True}

@app.post("/api/doc/{doc_id}/pages/insert_blank")
def insert_blank(doc_id: str, payload: Dict[str, Any] = Body(...)):
    after_page = int(payload.get("after_page", 0))
    bg = payload.get("bg", "#ffffff")
    p = _assert_doc_exists(doc_id)

    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if after_page < 0 or after_page > doc.page_count:
            doc.close()
            raise HTTPException(status_code=400, detail="after_page out of range")

        # Determine size from neighbor
        if doc.page_count > 0:
            ref_idx = max(0, min(doc.page_count-1, after_page-1))
            ref_page = doc.load_page(ref_idx)
            rect = ref_page.rect
        else:
            rect = fitz.Rect(0, 0, 595, 842)  # A4 default

        new_page = doc.new_page(pno=after_page, width=rect.width, height=rect.height)
        new_page.draw_rect(new_page.rect, color=None, fill=_hex_to_rgb01(bg))

        _save_doc(doc, doc_id)

    return {"ok": True}

def _grid_dims(count: int, orientation: str):
    count = max(1, int(count))
    s = math.sqrt(count)
    if orientation == "vertical":
        rows = math.ceil(s)
        cols = math.ceil(count / rows)
        if rows < cols:
            rows, cols = cols, rows
    else:  # horizontal default
        cols = math.ceil(s)
        rows = math.ceil(count / cols)
        if cols < rows:
            cols, rows = rows, cols
    return rows, cols

@app.post("/api/doc/{doc_id}/pages/add_advertising")
def add_advertising(doc_id: str, payload: Dict[str, Any] = Body(...)):
    after_page = int(payload.get("after_page", 0))
    count = int(payload.get("count", 6))
    orientation = str(payload.get("orientation", "horizontal")).lower()
    bg = payload.get("bg", "#ffffff")
    line = payload.get("line", "#d94b5e")
    thickness = float(payload.get("thickness", 6.0))

    p = _assert_doc_exists(doc_id)

    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if after_page < 0 or after_page > doc.page_count:
            doc.close()
            raise HTTPException(status_code=400, detail="after_page out of range")

        # Size from neighbor
        ref_idx = max(0, min(doc.page_count-1, after_page-1)) if doc.page_count else 0
        rect = doc.load_page(ref_idx).rect if doc.page_count else fitz.Rect(0,0,595,842)

        page = doc.new_page(pno=after_page, width=rect.width, height=rect.height)
        page.draw_rect(page.rect, color=None, fill=_hex_to_rgb01(bg))

        rows, cols = _grid_dims(count, "vertical" if orientation.startswith("v") else "horizontal")

        # Compute margins as proportion
        margin = thickness * 3
        inner = fitz.Rect(margin, margin, rect.width - margin, rect.height - margin)

        w = inner.width / cols
        h = inner.height / rows

        # Draw outer border
        page.draw_rect(inner, color=_hex_to_rgb01(line), width=thickness)

        # Draw internal grid lines
        for c in range(1, cols):
            x = inner.x0 + c*w
            page.draw_line(fitz.Point(x, inner.y0), fitz.Point(x, inner.y1), color=_hex_to_rgb01(line), width=thickness)
        for r in range(1, rows):
            y = inner.y0 + r*h
            page.draw_line(fitz.Point(inner.x0, y), fitz.Point(inner.x1, y), color=_hex_to_rgb01(line), width=thickness)

        _save_doc(doc, doc_id)

    return {"ok": True, "rows": rows, "cols": cols}

@app.post("/api/doc/{doc_id}/pages/duplicate")
def duplicate_page(doc_id: str, payload: Dict[str, Any] = Body(...)):
    page_num = int(payload.get("page", 1))
    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=400, detail="page out of range")
        idx = page_num - 1
        # insert a copy right after idx
        doc.insert_pdf(doc, from_page=idx, to_page=idx, start_at=idx+1)
        _save_doc(doc, doc_id)
    return {"ok": True}

@app.post("/api/doc/{doc_id}/pages/delete")
def delete_page(doc_id: str, payload: Dict[str, Any] = Body(...)):
    page_num = int(payload.get("page", 1))
    p = _assert_doc_exists(doc_id)
    with _lock_for(doc_id):
        doc = fitz.open(p.as_posix())
        if doc.page_count <= 1:
            doc.close()
            raise HTTPException(status_code=400, detail="cannot delete last page")
        if page_num < 1 or page_num > doc.page_count:
            doc.close()
            raise HTTPException(status_code=400, detail="page out of range")
        doc.delete_page(page_num - 1)
        _save_doc(doc, doc_id)
    return {"ok": True}
