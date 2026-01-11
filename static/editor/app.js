
const ZOOM = 1.6;

const els = {
  statusBadge: document.getElementById("statusBadge"),
  fileInput: document.getElementById("fileInput"),
  fileName: document.getElementById("fileName"),
  prevBtn: document.getElementById("prevBtn"),
  nextBtn: document.getElementById("nextBtn"),
  toggleTextBtn: document.getElementById("toggleTextBtn"),
  toggleImgBtn: document.getElementById("toggleImgBtn"),
  addTextBtn: document.getElementById("addTextBtn"),
  addImgBtn: document.getElementById("addImgBtn"),
  imgInput: document.getElementById("imgInput"),
  addPageBtn: document.getElementById("addPageBtn"),
  adPageBtn: document.getElementById("adPageBtn"),
  dupBtn: document.getElementById("dupBtn"),
  delPageBtn: document.getElementById("delPageBtn"),
  downloadBtn: document.getElementById("downloadBtn"),

  pageImg: document.getElementById("pageImg"),
  overlay: document.getElementById("overlay"),
  canvasWrap: document.getElementById("canvasWrap"),
  pageInfo: document.getElementById("pageInfo"),

  selType: document.getElementById("selType"),
  xInp: document.getElementById("xInp"),
  yInp: document.getElementById("yInp"),
  wInp: document.getElementById("wInp"),
  hInp: document.getElementById("hInp"),
  deleteSelectedBtn: document.getElementById("deleteSelectedBtn"),

  redactTextChk: document.getElementById("redactTextChk"),
  richEditor: document.getElementById("richEditor"),
  applyTextBtn: document.getElementById("applyTextBtn"),
  textColor: document.getElementById("textColor"),
  textSize: document.getElementById("textSize"),
  textFont: document.getElementById("textFont"),
  alignSel: document.getElementById("alignSel"),
  bgColor: document.getElementById("bgColor"),

  toast: document.getElementById("toast"),
};

let state = {
  docId: localStorage.getItem("docId") || null,
  fileName: localStorage.getItem("fileName") || "",
  page: Number(localStorage.getItem("page") || "1"),
  pageCount: 0,
  detectText: false,
  detectImages: false,
  boxes: [],
  selected: null, // {type, bbox, text?}
  drawMode: null, // "text" | "image" | null
  drawStart: null,
  selRectEl: null,
  bgGuess: "#ffffff",
  userImages: [], // {id, page, bbox, file}
};

function toast(msg){
  els.toast.textContent = msg;
  els.toast.classList.add("show");
  setTimeout(()=>els.toast.classList.remove("show"), 2200);
}

async function api(path, options = {}){
  const res = await fetch(path, options);
  let data = null;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) data = await res.json().catch(()=>null);
  if (!res.ok){
    const detail = data?.detail || res.statusText || "Error";
    throw new Error(detail);
  }
  return data;
}

function setDoc(docId, fileName){
  state.docId = docId;
  state.fileName = fileName || "";
  localStorage.setItem("docId", docId || "");
  localStorage.setItem("fileName", state.fileName);
  els.fileName.textContent = state.fileName;
  els.statusBadge.textContent = docId ? `PDF cargado` : "Sin PDF";
}

function setPage(page){
  state.page = Math.max(1, page|0);
  localStorage.setItem("page", String(state.page));
}

function clearSelection(){
  state.selected = null;
  els.selType.textContent = "Nada";
  els.deleteSelectedBtn.disabled = true;
  if (state.selRectEl){
    state.selRectEl.remove();
    state.selRectEl = null;
  }
}

function setSelection(bbox, type, text = null){
  state.selected = {bbox, type, text};
  els.selType.textContent = type;
  els.deleteSelectedBtn.disabled = false;

  const [x0,y0,x1,y1] = bbox;
  els.xInp.value = x0.toFixed(2);
  els.yInp.value = y0.toFixed(2);
  els.wInp.value = (x1-x0).toFixed(2);
  els.hInp.value = (y1-y0).toFixed(2);
}

function getSelectionBbox(){
  const x = Number(els.xInp.value || "0");
  const y = Number(els.yInp.value || "0");
  const w = Number(els.wInp.value || "0");
  const h = Number(els.hInp.value || "0");
  return [x, y, x+w, y+h];
function showSelectionRect(pdfBBox){
  if (!pdfBBox) return;
  if (!state.selRectEl){
    state.selRectEl = document.createElement("div");
    state.selRectEl.className = "selRect";
    // handles
    const hs = ["nw","n","ne","e","se","s","sw","w"];
    for (const h of hs){
      const el = document.createElement("div");
      el.className = `handle ${h}`;
      el.dataset.handle = h;
      el.addEventListener("pointerdown", (ev)=>{
        ev.preventDefault(); ev.stopPropagation();
        startTransform(ev, h);
      });
      state.selRectEl.appendChild(el);
    }
    state.selRectEl.addEventListener("pointerdown", (ev)=>{
      // drag/move (but not on handle)
      if (ev.target && ev.target.classList.contains("handle")) return;
      ev.preventDefault(); ev.stopPropagation();
      startTransform(ev, "move");
    });
    els.overlay.appendChild(state.selRectEl);
  }
  const [x0,y0,x1,y1] = pdfToOverlay(pdfBBox);
  state.selRectEl.style.left = `${x0}px`;
  state.selRectEl.style.top = `${y0}px`;
  state.selRectEl.style.width = `${Math.max(2, x1-x0)}px`;
  state.selRectEl.style.height = `${Math.max(2, y1-y0)}px`;
}

let _transform = null; // {kind, handle, startX, startY, startBBox}

function startTransform(ev, handle){
  if (!state.selected || !state.selected.bbox) return;
  els.overlay.setPointerCapture?.(ev.pointerId);
  _transform = {
    handle,
    startX: ev.clientX,
    startY: ev.clientY,
    startBBox: [...state.selected.bbox],
  };
  state.selRectEl?.classList.add("moving");
}

function clampBBox(bb){
  const minW = 6, minH = 6;
  let [x0,y0,x1,y1] = bb;
  if (x1-x0 < minW) x1 = x0 + minW;
  if (y1-y0 < minH) y1 = y0 + minH;
  return [x0,y0,x1,y1];
}

document.addEventListener("pointermove", (ev)=>{
  if (!_transform || !state.selected) return;
  const dxPx = ev.clientX - _transform.startX;
  const dyPx = ev.clientY - _transform.startY;
  // Convert overlay pixels to PDF units
  const s = overlayScale();
  const dx = dxPx / (ZOOM * s);
  const dy = dyPx / (ZOOM * s);

  let [x0,y0,x1,y1] = _transform.startBBox;
  const h = _transform.handle;

  if (h === "move"){
    x0 += dx; x1 += dx; y0 += dy; y1 += dy;
  } else {
    if (h.includes("w")) x0 += dx;
    if (h.includes("e")) x1 += dx;
    if (h.includes("n")) y0 += dy;
    if (h.includes("s")) y1 += dy;
    // side handles: single letter
    if (h === "w") x0 += dx;
    if (h === "e") x1 += dx;
    if (h === "n") y0 += dy;
    if (h === "s") y1 += dy;
  }

  const bb = clampBBox([x0,y0,x1,y1]);
  // update selection + inputs + selection rect
  state.selected.bbox = bb;
  els.xInp.value = bb[0].toFixed(2);
  els.yInp.value = bb[1].toFixed(2);
  els.wInp.value = (bb[2]-bb[0]).toFixed(2);
  els.hInp.value = (bb[3]-bb[1]).toFixed(2);
  showSelectionRect(bb);
});

document.addEventListener("pointerup", async ()=>{
  if (!_transform) return;
  const startBBox = _transform.startBBox;
  _transform = null;
  state.selRectEl?.classList.remove("moving");

  // If we were transforming a user-added image, commit automatically on mouseup
  if (state.selected?.type === "user_image" && state.selected.userImageId){
    const bb = state.selected.bbox;
    const changed = Math.abs(bb[0]-startBBox[0]) + Math.abs(bb[1]-startBBox[1]) + Math.abs(bb[2]-startBBox[2]) + Math.abs(bb[3]-startBBox[3]);
    if (changed > 0.5){
      await commitUserImageTransform(startBBox, bb);
    }
  }
});

}

function overlayScale(){
  const naturalW = els.pageImg.naturalWidth || 1;
  const naturalH = els.pageImg.naturalHeight || 1;
  const displayW = els.pageImg.clientWidth || 1;
  const s = displayW / naturalW;
  return s;
}

function pdfToOverlay(bbox){
  const s = overlayScale();
  const [x0,y0,x1,y1] = bbox;
  return [x0*ZOOM*s, y0*ZOOM*s, x1*ZOOM*s, y1*ZOOM*s];
}
function overlayToPdf(bboxOverlay){
  const s = overlayScale();
  const [x0,y0,x1,y1] = bboxOverlay;
  return [x0/(ZOOM*s), y0/(ZOOM*s), x1/(ZOOM*s), y1/(ZOOM*s)];
}

function renderBoxes(){
  els.overlay.innerHTML = "";
  els.overlay.style.width = `${els.pageImg.clientWidth}px`;
  els.overlay.style.height = `${els.pageImg.clientHeight}px`;

  // Detected boxes
  for (const b of state.boxes){
    const div = document.createElement("div");
    div.className = `box ${b.type}`;
    const [x0,y0,x1,y1] = pdfToOverlay(b.bbox);
    div.style.left = `${x0}px`;
    div.style.top = `${y0}px`;
    div.style.width = `${Math.max(2, x1-x0)}px`;
    div.style.height = `${Math.max(2, y1-y0)}px`;
    div.title = b.type === "text" ? b.text : "Imagen";
    div.addEventListener("click", (ev)=>{
      ev.stopPropagation();
      document.querySelectorAll(".box.selected").forEach(el=>el.classList.remove("selected"));
      div.classList.add("selected");
      clearSelection();
      setSelection(b.bbox, b.type, b.text || null);
      if (b.type === "text" && b.text){
        els.richEditor.innerHTML = `<div>${escapeHtml(b.text)}</div>`;
      }
    });
    els.overlay.appendChild(div);
  }

  // User-added images (editable)
  for (const ui of state.userImages.filter(u=>u.page === state.page)){
    const div = document.createElement("div");
    div.className = "box image userimg";
    const [x0,y0,x1,y1] = pdfToOverlay(ui.bbox);
    div.style.left = `${x0}px`;
    div.style.top = `${y0}px`;
    div.style.width = `${Math.max(2, x1-x0)}px`;
    div.style.height = `${Math.max(2, y1-y0)}px`;
    div.title = `Imagen añadida: ${ui.name || "imagen"}`;
    div.addEventListener("click", (ev)=>{
      ev.stopPropagation();
      document.querySelectorAll(".box.selected").forEach(el=>el.classList.remove("selected"));
      div.classList.add("selected");
      clearSelection();
      setSelection(ui.bbox, "user_image", null);
      state.selected.userImageId = ui.id;
    });
    els.overlay.appendChild(div);
  }

  // Keep selection rect on top if exists
  if (state.selected?.bbox){
    showSelectionRect(state.selected.bbox);
  }
  if (state.selRectEl){
    els.overlay.appendChild(state.selRectEl);
  }
}

function escapeHtml(s){
  return s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
}

async function refreshMeta(){
  if (!state.docId) return;
  const meta = await api(`/api/doc/${state.docId}/meta`);
  state.pageCount = meta.page_count;
  if (state.page > state.pageCount) setPage(state.pageCount);
  els.pageInfo.textContent = `Página ${state.page} / ${state.pageCount}`;
}

async function refreshBgGuess(){
  if (!state.docId) return;
  try{
    const r = await api(`/api/doc/${state.docId}/page/${state.page}/bg_color`);
    state.bgGuess = r.bg || "#ffffff";
  }catch(_e){
    state.bgGuess = "#ffffff";
  }
  els.bgColor.value = state.bgGuess;
}

async function loadPage(){
  if (!state.docId) return;

  clearSelection();
  await refreshMeta();
  await refreshBgGuess();

  const ts = Date.now();
  els.pageImg.src = `/api/doc/${state.docId}/page/${state.page}/render?zoom=${ZOOM}&ts=${ts}`;
}

async function fetchBoxes(){
  if (!state.docId) return;
  const url = new URL(`${location.origin}/api/doc/${state.docId}/page/${state.page}/boxes`);
  url.searchParams.set("text", state.detectText ? "true" : "false");
  url.searchParams.set("images", state.detectImages ? "true" : "false");
  const data = await api(url.pathname + url.search);
  state.boxes = data.boxes || [];
}

async function syncBoxes(){
  await fetchBoxes();
  renderBoxes();
}

// -------------------- Upload --------------------
els.fileInput.addEventListener("change", async ()=>{
  const f = els.fileInput.files?.[0];
  if (!f) return;
  try{
    toast("Subiendo PDF…");
    const fd = new FormData();
    fd.append("file", f);
    const r = await api(`/api/upload`, {method:"POST", body: fd});
    setDoc(r.doc_id, r.filename || f.name);
    setPage(1);
    toast("PDF cargado");
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }finally{
    els.fileInput.value = "";
  }
});

// -------------------- Navigation --------------------
els.prevBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  setPage(state.page - 1);
  await loadPage();
});
els.nextBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  setPage(state.page + 1);
  await loadPage();
});

els.toggleTextBtn.addEventListener("click", async ()=>{
  state.detectText = !state.detectText;
  els.toggleTextBtn.textContent = `Detectar texto: ${state.detectText ? "ON" : "OFF"}`;
  await syncBoxes();
});
els.toggleImgBtn.addEventListener("click", async ()=>{
  state.detectImages = !state.detectImages;
  els.toggleImgBtn.textContent = `Detectar imágenes: ${state.detectImages ? "ON" : "OFF"}`;
  await syncBoxes();
});

// -------------------- Image insert/replace --------------------
let pendingImageBBox = null;
let pendingImageRedact = false;async function commitUserImageTransform(oldBBox, newBBox){
  try{
    const id = state.selected?.userImageId;
    const ui = state.userImages.find(x=>x.id === id);
    if (!ui) return;
    toast("Aplicando cambios de imagen…");
    const fd = new FormData();
    fd.append("file", ui.file);
    const url = `/api/doc/${state.docId}/page/${state.page}/apply_image?bbox=${encodeURIComponent(JSON.stringify(newBBox))}` +
      `&redact=true&redact_bbox=${encodeURIComponent(JSON.stringify(oldBBox))}&fill=${encodeURIComponent(state.bgGuess)}`;
    await api(url, {method:"POST", body: fd});
    ui.bbox = newBBox;
    toast("Imagen actualizada");
    await loadPage();
    // reselect
    clearSelection();
    setSelection(ui.bbox, "user_image", null);
    state.selected.userImageId = ui.id;
  }catch(e){
    alert(`Error: ${e.message}`);
  }
}



els.addImgBtn.addEventListener("click", ()=>{
  if (!state.docId) return alert("Sube un PDF primero.");
  if (state.selected && state.selected.type === "image"){
    // Replace detected image immediately
    pendingImageBBox = state.selected.bbox;
    pendingImageRedact = true;
    els.imgInput.click();
    return;
  }
  // New image: no need to draw bbox — we will place it centered with a visible standard size
  pendingImageBBox = null;
  pendingImageRedact = false;
  els.imgInput.click();
});

els.imgInput.addEventListener("change", async ()=>{
  const f = els.imgInput.files?.[0];
  if (!f) return;
  if (!state.docId) return;
if (!pendingImageBBox){
  // Compute a centered, visible bbox (standard size or based on image size)
  const pageW = (els.pageImg.naturalWidth || 1) / ZOOM;
  const pageH = (els.pageImg.naturalHeight || 1) / ZOOM;

  // Load image dimensions
  const urlObj = URL.createObjectURL(f);
  const img = new Image();
  img.src = urlObj;
  try{ await img.decode(); }catch(_e){}
  URL.revokeObjectURL(urlObj);

  // px -> pt (approx, assuming 96dpi)
  let w = Math.max(120, img.naturalWidth * 0.75);
  let h = Math.max(120, img.naturalHeight * 0.75);

  const margin = 36;
  const maxW = Math.max(120, pageW - margin*2);
  const maxH = Math.max(120, pageH - margin*2);
  const scale = Math.min((maxW*0.60)/w, (maxH*0.60)/h, 1.0);
  w = Math.max(140, Math.min(maxW, w*scale));
  h = Math.max(100, Math.min(maxH, h*scale));

  const x0 = (pageW - w)/2;
  const y0 = (pageH - h)/2;
  pendingImageBBox = [x0, y0, x0+w, y0+h];
  pendingImageRedact = false;
}  try{
    toast("Aplicando imagen…");
    const fd = new FormData();
    fd.append("file", f);
    const bboxStr = JSON.stringify(pendingImageBBox);
    const url = `/api/doc/${state.docId}/page/${state.page}/apply_image?bbox=${encodeURIComponent(bboxStr)}&redact=${pendingImageRedact ? "true":"false"}`;
    await api(url, {method:"POST", body: fd});
    toast("Imagen aplicada");
// Register as user-editable image (only for newly added images)
if (!pendingImageRedact){
  const id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2);
  const ui = {id, page: state.page, bbox: pendingImageBBox, file: f, name: f.name};
  state.userImages.push(ui);
  // Select it
  clearSelection();
  setSelection(ui.bbox, "user_image", null);
  state.selected.userImageId = id;
}

    // clear pending
    pendingImageBBox = null;
    pendingImageRedact = false;
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }finally{
    els.imgInput.value = "";
  }
});

// -------------------- Text insert/edit --------------------
els.addTextBtn.addEventListener("click", ()=>{
  if (!state.docId) return alert("Sube un PDF primero.");
  state.drawMode = "text";
  toast("Dibuja un rectángulo donde quieres el texto…");
  // reset editor placeholder
  if (els.richEditor.textContent.trim() === "" || els.richEditor.textContent.includes("Escribe aquí")){
    els.richEditor.innerHTML = `<div style="color:#9bb0d0">Escribe aquí…</div>`;
  }
});

document.querySelectorAll(".tool").forEach(btn=>{
  btn.addEventListener("click", ()=>{
    const cmd = btn.dataset.cmd;
    document.execCommand(cmd, false, null);
    els.richEditor.focus();
  });
});

function selectionInEditor(){
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  return els.richEditor.contains(range.commonAncestorContainer);
}
function wrapSelectionWithSpan(style){
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!selectionInEditor()) return false;
  if (range.collapsed) return false;
  // Use insertHTML to avoid surroundContents errors across nodes
  const html = `<span style="${style}">${sel.toString().replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")}</span>`;
  document.execCommand("insertHTML", false, html);
  return true;
}

els.textColor.addEventListener("input", ()=>{
  if (selectionInEditor() && !window.getSelection().isCollapsed){
    document.execCommand("foreColor", false, els.textColor.value);
  } else {
    els.richEditor.style.color = els.textColor.value;
  }
  els.richEditor.focus();
});

els.textFont.addEventListener("change", ()=>{
  if (selectionInEditor() && !window.getSelection().isCollapsed){
    document.execCommand("fontName", false, els.textFont.value);
  } else {
    els.richEditor.style.fontFamily = els.textFont.value;
  }
  els.richEditor.focus();
});

els.textSize.addEventListener("input", ()=>{
  const px = Number(els.textSize.value || "16");
  if (selectionInEditor() && !window.getSelection().isCollapsed){
    wrapSelectionWithSpan(`font-size:${px}px`);
  } else {
    els.richEditor.style.fontSize = `${px}px`;
  }
  els.richEditor.focus();
});

// Apply text: render to PNG with html2canvas and insert image into PDF
els.applyTextBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  const bbox = state.selected?.bbox || getSelectionBbox();
  if (!bbox || (bbox[2]-bbox[0] <= 2) || (bbox[3]-bbox[1] <= 2)){
    return alert("Selecciona o dibuja un área para el texto.");
  }

  // Prepare a clone container for rendering
  const editorClone = document.createElement("div");
  editorClone.style.padding = "10px";
  editorClone.style.minWidth = "1px";
  editorClone.style.fontFamily = els.textFont.value;
  editorClone.style.fontSize = `${Number(els.textSize.value || "16")}px`;
  editorClone.style.color = els.textColor.value;
  editorClone.style.background = els.bgColor.value;
  editorClone.style.lineHeight = "1.2";
  editorClone.style.borderRadius = "8px";
  editorClone.style.display = "inline-block";
  editorClone.innerHTML = els.richEditor.innerHTML;

  // Offscreen render
  const off = document.createElement("div");
  off.style.position = "fixed";
  off.style.left = "-10000px";
  off.style.top = "0";
  off.appendChild(editorClone);
  document.body.appendChild(off);

  try{
    toast("Aplicando texto…");
    const canvas = await html2canvas(editorClone, {backgroundColor: els.bgColor.value});
    const png = canvas.toDataURL("image/png");

    const payload = {
      bbox,
      redact: els.redactTextChk.checked || (state.selected?.type === "text"),
      png_data_url: png,
      style: {
        font: els.textFont.value,
        size: Number(els.textSize.value || "16"),
        color: els.textColor.value,
        align: Number(els.alignSel.value || "0"),
      }
    };
    await api(`/api/doc/${state.docId}/page/${state.page}/apply_richtext`, {
      method:"POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify(payload)
    });
    toast("Texto aplicado");
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }finally{
    off.remove();
  }
});

// -------------------- Delete selected --------------------
els.deleteSelectedBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  const bbox = state.selected?.bbox || getSelectionBbox();
  if (!bbox) return;
  const ok = confirm("¿Eliminar el contenido dentro del área seleccionada? (Esto modifica el PDF)");
  if (!ok) return;
  try{
    toast("Eliminando…");
    await api(`/api/doc/${state.docId}/page/${state.page}/delete_bbox`, {
      method:"POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({bbox})
    });
    toast("Eliminado");
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }
});

// -------------------- Page operations --------------------
els.addPageBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  const bg = prompt("Color de fondo (hex). Enter para usar el detectado:", state.bgGuess) || state.bgGuess;
  try{
    toast("Creando página…");
    await api(`/api/doc/${state.docId}/pages/insert_blank`, {
      method:"POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({after_page: state.page, bg})
    });
    toast("Página creada");
    // go to new page
    setPage(state.page + 1);
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }
});

els.adPageBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  const countStr = prompt("¿Cuántas casillas quieres? (ej: 6, 8, 9)", "6");
  if (!countStr) return;
  const count = Number(countStr);
  if (!Number.isFinite(count) || count < 1) return alert("Número inválido.");

  const orient = prompt("Orientación: horizontal o vertical", "horizontal") || "horizontal";
  const bg = prompt("Color de fondo (hex). Enter para usar el detectado:", state.bgGuess) || state.bgGuess;
  const line = prompt("Color de líneas (hex)", "#d94b5e") || "#d94b5e";

  try{
    toast("Creando página de publicidad…");
    await api(`/api/doc/${state.docId}/pages/add_advertising`, {
      method:"POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({after_page: state.page, count, orientation: orient, bg, line, thickness: 6})
    });
    toast("Página publicidad creada");
    setPage(state.page + 1);
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }
});

els.dupBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  try{
    toast("Duplicando…");
    await api(`/api/doc/${state.docId}/pages/duplicate`, {
      method:"POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({page: state.page})
    });
    toast("Página duplicada");
    setPage(state.page + 1);
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }
});

els.delPageBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  const ok = confirm(`¿Eliminar la página ${state.page}?`);
  if (!ok) return;
  try{
    toast("Eliminando página…");
    await api(`/api/doc/${state.docId}/pages/delete`, {
      method:"POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({page: state.page})
    });
    toast("Página eliminada");
    setPage(Math.max(1, state.page - 1));
    await loadPage();
  }catch(e){
    alert(`Error: ${e.message}`);
  }
});

// -------------------- Download (no navigation) --------------------
els.downloadBtn.addEventListener("click", async ()=>{
  if (!state.docId) return;
  try{
    toast("Preparando descarga…");
    const res = await fetch(`/api/doc/${state.docId}/download`, {cache:"no-store"});
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "edited.pdf";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast("Descargando…");
  }catch(e){
    alert(`Error: ${e.message}`);
  }
});

// -------------------- Drawing selection on overlay --------------------
function overlayPos(ev){
  const rect = els.overlay.getBoundingClientRect();
  const x = ev.clientX - rect.left;
  const y = ev.clientY - rect.top;
  return {x,y};
}

els.overlay.addEventListener("mousedown", (ev)=>{
  // Clicking empty area clears
  if (ev.target === els.overlay){
    document.querySelectorAll(".box.selected").forEach(el=>el.classList.remove("selected"));
    clearSelection();
  }
  if (!state.drawMode) return;

  const {x,y} = overlayPos(ev);
  state.drawStart = {x,y};
  if (!state.selRectEl){
    state.selRectEl = document.createElement("div");
    state.selRectEl.className = "selRect";
    els.overlay.appendChild(state.selRectEl);
  }
  state.selRectEl.style.left = `${x}px`;
  state.selRectEl.style.top = `${y}px`;
  state.selRectEl.style.width = `1px`;
  state.selRectEl.style.height = `1px`;
});

els.overlay.addEventListener("mousemove", (ev)=>{
  if (!state.drawStart || !state.drawMode || !state.selRectEl) return;
  const {x,y} = overlayPos(ev);
  const x0 = Math.min(state.drawStart.x, x);
  const y0 = Math.min(state.drawStart.y, y);
  const x1 = Math.max(state.drawStart.x, x);
  const y1 = Math.max(state.drawStart.y, y);
  state.selRectEl.style.left = `${x0}px`;
  state.selRectEl.style.top = `${y0}px`;
  state.selRectEl.style.width = `${Math.max(2, x1-x0)}px`;
  state.selRectEl.style.height = `${Math.max(2, y1-y0)}px`;
});

els.overlay.addEventListener("mouseup", (ev)=>{
  if (!state.drawStart || !state.drawMode || !state.selRectEl) return;
  const {x,y} = overlayPos(ev);
  const x0 = Math.min(state.drawStart.x, x);
  const y0 = Math.min(state.drawStart.y, y);
  const x1 = Math.max(state.drawStart.x, x);
  const y1 = Math.max(state.drawStart.y, y);
  state.drawStart = null;

  const pdfBBox = overlayToPdf([x0,y0,x1,y1]);
  clearSelection();
  setSelection(pdfBBox, state.drawMode === "text" ? "text" : "image");

  if (state.drawMode === "image"){
    pendingImageBBox = pdfBBox;
    pendingImageRedact = false;
    state.drawMode = null;
    els.imgInput.click(); // immediate apply on file choose
  } else {
    // text: keep drawMode off, let user type and apply
    state.drawMode = null;
    els.richEditor.focus();
  }
});

els.pageImg.addEventListener("load", async ()=>{
  // Resize overlay to match displayed image
  els.overlay.style.width = `${els.pageImg.clientWidth}px`;
  els.overlay.style.height = `${els.pageImg.clientHeight}px`;

  // Ensure overlay positioned over image
  const imgRect = els.pageImg.getBoundingClientRect();
  const wrapRect = els.canvasWrap.getBoundingClientRect();
  const left = imgRect.left - wrapRect.left + els.canvasWrap.scrollLeft;
  const top = imgRect.top - wrapRect.top + els.canvasWrap.scrollTop;
  els.overlay.style.left = `${left}px`;
  els.overlay.style.top = `${top}px`;

  if (state.detectText || state.detectImages) await syncBoxes();
});

// Keep overlay aligned on scroll
els.canvasWrap.addEventListener("scroll", ()=>{
  const imgRect = els.pageImg.getBoundingClientRect();
  const wrapRect = els.canvasWrap.getBoundingClientRect();
  const left = imgRect.left - wrapRect.left + els.canvasWrap.scrollLeft;
  const top = imgRect.top - wrapRect.top + els.canvasWrap.scrollTop;
  els.overlay.style.left = `${left}px`;
  els.overlay.style.top = `${top}px`;
});

// -------------------- Init --------------------
(async function init(){
  try{
    const h = await api("/api/health");
    console.log("backend ok", h);
  }catch(e){
    alert("El backend no responde. Revisa que Render esté activo.");
  }

  if (state.docId){
    setDoc(state.docId, state.fileName);
    await loadPage();
  } else {
    setDoc(null, "");
  }
})();


function syncInputsToSelection(){
  if (!state.selected) return;
  const bb = getSelectionBbox();
  state.selected.bbox = bb;
  showSelectionRect(bb);
}
["xInp","yInp","wInp","hInp"].forEach(k=>{
  els[k].addEventListener("input", ()=>syncInputsToSelection());
});
