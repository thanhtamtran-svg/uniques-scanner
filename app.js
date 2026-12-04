// Scanner app — 3 màn hình: Bắt đầu → Xem lại (thanh công cụ ở đáy) → Lưu.
// Chụp xong máy tự tìm mép, làm phẳng, làm sạch, làm rõ chữ; chỉnh sửa là tuỳ chọn.
// Mọi xử lý chạy trong trình duyệt; không gửi ảnh đi đâu.
import { scanDocument, extractDocument, createCornerEditor } from './vendor/scanic/scanic.js';
import { enhance } from './enhance.js?v=0.24.2';
import { predictGrid, applyGrid, fitGridToQuad, isReady as flattenReady, DOWNLOAD_MB as FLATTEN_MB } from './dewarp.js?v=0.24.2';
import { detectTextMask, isReady as textReady, DOWNLOAD_MB as TEXT_MB } from './textmask.js?v=0.24.2';
import { suggestDocType } from './naming.js?v=0.24.2';
import { saveScan, listScans, countScans, deleteScan, requestPersistence } from './library.js?v=0.24.2';

// iOS Safari giới hạn diện tích một canvas (~16,7 triệu điểm ảnh). Giữ cạnh dài <= 4096
// (ảnh 12 MP của iPhone giữ nguyên; ảnh 24/48 MP được thu nhỏ), vẫn đủ cho A4 ở 300 DPI.
const MAX_SIDE = 4096;
const FILTER_NAMES = { color: 'Colour', clear: 'Clear text', bw: 'B&W', original: 'Original' };
// Kiểu lọc mặc định do ứng dụng tự chọn cho từng trang (chủ sản phẩm quyết định 2026-11-28, U22):
//  - tài liệu có màu  -> Colour, Contrast 50%, không làm đậm;
//  - tài liệu trắng đen -> B&W, Contrast 100%, Darken faint text 100%.
const AUTO_COLOUR = { filter: 'color', strength: 0.5, boost: 0 };
const AUTO_MONO = { filter: 'bw', strength: 1, boost: 1 };
// "Tài liệu có màu" = từ 0,1% diện tích trở lên là điểm có màu RÕ (U28: một con dấu đỏ nhạt cũng đủ).
// Chọn theo số đo trên ảnh mẫu (QUYET-DINH-THIET-KE.md, mục tự chọn kiểu lọc). Trước v0.24.2: 2%, đo trên ảnh 256 điểm.
const COLOUR_SHARE_MIN = 0.001;
const COLOUR_SIDE = 1024;  // đo trên ảnh thu nhỏ còn cạnh dài 1024: nét mảnh (vòng con dấu, chữ ký) chưa bị nhoà màu
const COLOUR_CHROMA = 30;  // độ chênh (0..255) giữa kênh màu mạnh nhất và yếu nhất để coi một điểm là có màu rõ

const $ = (id) => document.getElementById(id);
const pages = [];
let cur = 0;       // trang đang xem
let nextId = 1;
// unsaved = co trang da quet / da sua ma chua tao file. Dung de canh bao khi dong hoac tai lai trang.
let unsaved = false;
window.addEventListener('beforeunload', (e) => {
  if (!pages.length || !unsaved) return;
  e.preventDefault();
  e.returnValue = ''; // trinh duyet tu hien cau hoi cua no; khong tuy bien duoc loi van
});

// ---------- Tiện ích ----------
// Màn hình chờ: busy(null) để tắt; busy('mô tả') hoặc busy({ title, text, info }).
// busyScope là thông tin "Page 2 of 3" khi đang xử lý nhiều trang. Thanh tiến trình luôn ở dạng
// "đang chạy" (không phần trăm) vì việc tải và chạy mô hình không báo được tiến độ thật.
let busyScope = '';
function busy(state) {
  if (!state) { $('busy').hidden = true; return; }
  const st = typeof state === 'string' ? { text: state } : state;
  $('busyTitle').textContent = st.title || 'Perfecting your scan';
  $('busyText').textContent = st.text || '';
  $('busyInfo').textContent = [busyScope, st.info].filter(Boolean).join(' · ');
  $('busy').hidden = false;
}
// Lần đầu trên máy này phải tải mô hình; các lần sau trình duyệt thường đã giữ sẵn.
function modelSeen(key) { try { return localStorage.getItem('model-' + key) === '1'; } catch (_) { return false; } }
function modelMark(key) { try { localStorage.setItem('model-' + key, '1'); } catch (_) { /* không sao */ } }
function modelState(key, ready, mb, working) {
  if (ready) return working;
  if (!modelSeen(key)) return { title: 'Getting things ready', text: 'Downloading the AI model for first use.', info: `About ${mb} MB, one time only` };
  return { title: 'Getting things ready', text: 'Loading the AI model.' };
}
// Thời gian (ms) từng bước xử lý của lần chạy gần nhất. Chỉ để soát tốc độ; không hiện cho người dùng.
let perf = {};
async function timed(name, fn) {
  const t = performance.now();
  try { return await fn(); } finally { perf[name] = (perf[name] || 0) + Math.round(performance.now() - t); }
}
function freeCanvas(c) { if (c) { c.width = 0; c.height = 0; } }
function canvasToBlob(canvas, quality) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not create the JPEG image'))), 'image/jpeg', quality));
}
async function blobToImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    // Dùng onload thay cho img.decode(): decode() có thể treo khi trang không hiển thị.
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not read the photo'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function blobToCanvas(blob) {
  const img = await blobToImage(blob);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  c.getContext('2d').drawImage(img, 0, 0);
  return c;
}
// Đọc ảnh chụp, thu nhỏ nếu cạnh dài vượt MAX_SIDE.
async function loadWorkingCanvas(file) {
  const img = await blobToImage(file);
  const s = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.naturalWidth * s);
  canvas.height = Math.round(img.naturalHeight * s);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}
function rotateCanvas(src, deg) {
  if (!deg) return src;
  const swap = deg === 90 || deg === 270;
  const c = document.createElement('canvas');
  c.width = swap ? src.height : src.width;
  c.height = swap ? src.width : src.height;
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}
// Báo lỗi trong ứng dụng (không dùng hộp thoại của trình duyệt). retry: hàm thử lại, nếu thử lại được.
function errDetail(e) {
  const m = String(e && e.message ? e.message : e || '').replace(/\s+/g, ' ').slice(0, 180);
  return m ? ` (Details: ${m})` : '';
}
let errorRetry = null;
function report(err, retry) {
  console.error(err);
  busy(null);
  $('errorText').textContent = err && err.message ? err.message : String(err);
  errorRetry = typeof retry === 'function' ? retry : null;
  $('errorRetry').hidden = !errorRetry;
  $('errorBox').hidden = false;
  (errorRetry ? $('errorRetry') : $('errorClose')).focus();
}
// Biểu tượng vẽ từ bộ dùng chung trong index.html.
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.appendChild(use);
  return svg;
}
function show(id) {
  for (const s of ['home', 'review', 'crop', 'sort', 'save', 'done', 'library', 'viewer']) $(s).hidden = s !== id;
  if (id === 'home') renderHome();
  window.scrollTo(0, 0);
}
// Home has two states: nothing scanned yet, or a scan in progress that can be continued or discarded.
function renderHome() {
  const n = pages.length;
  $('resumeBox').hidden = n === 0;
  $('startBox').hidden = n > 0;
  $('resumeInfo').textContent = n ? `${n} ${n === 1 ? 'page' : 'pages'} in progress` : '';
  countScans()
    .then((k) => { $('libraryCount').textContent = k ? `${k} saved ${k === 1 ? 'document' : 'documents'}` : 'No saved documents yet'; })
    .catch(() => { $('libraryCount').textContent = 'Not available in this browser'; });
}
function releasePage(p) {
  if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
  if (p.smallUrl) URL.revokeObjectURL(p.smallUrl);
  if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
  p.previewUrl = null;
}
// Quên mọi thứ thuộc lượt quét cũ (trang, tên, định dạng, mã lượt quét). Gọi khi bắt đầu lượt mới VÀ khi
// trang cuối cùng bị xoá — nếu không, tài liệu quét sau sẽ ghi đè bản đã lưu của tài liệu trước trong My scans.
function resetSession() {
  for (const p of pages) releasePage(p);
  dropPreview();
  pages.length = 0; cur = 0; zoom = 1; unsaved = false;
  sessionName = ''; sessionStamp = ''; nameEdited = false; nameLocked = false; clearTimeout(naming.timer); naming = { key: '', type: null, running: naming.running, timer: 0 }; scanId = ''; lastKept = false; saveFormat = null; formatChosen = false; pdfCache = { key: '', blob: null, promise: null };
}
function startNewScan() {
  const n = pages.length;
  // Chỉ hỏi khi còn thứ chưa được cất vào My scans; đã lưu rồi thì đi tiếp luôn.
  if (n && unsaved && !confirm(`Start a new scan? The current ${n === 1 ? 'page has' : n + ' pages have'} not been saved and will be discarded.`)) return;
  resetSession();
  closeSheets();
  resetSaveResult();
  show('home');
}

// ---------- Lựa chọn gần nhất (nhớ trên máy này, thay cho mục Settings) ----------
// Bộ lọc và công tắc tự làm sạch người dùng chọn lần trước được dùng cho trang mới.
const PREFS = { clean: 'on' };
function getPref(key) {
  try { return localStorage.getItem('pref-' + key) || PREFS[key]; } catch (_) { return PREFS[key]; }
}
function setPref(key, value) {
  try { localStorage.setItem('pref-' + key, value); } catch (_) { /* không lưu được cũng không sao */ }
}

// ---------- Xử lý ảnh: tìm mép → làm phẳng → tìm vùng chữ → lọc ----------
function fullCorners(c) {
  return {
    topLeft: { x: 0, y: 0 }, topRight: { x: c.width, y: 0 },
    bottomRight: { x: c.width, y: c.height }, bottomLeft: { x: 0, y: c.height },
  };
}
// Mo hinh tim mep va bo chay deu nam ngay trong trang (khong goi may chu ngoai).
const ML_ASSETS = {
  modelUrl: new URL('./vendor/scanic/doccornernet_lean.ort', import.meta.url).href,
  wasmPaths: new URL('./vendor/ort/', import.meta.url).href,
  numThreads: 1,
};
// Tìm mép giấy: luôn thử AI trước; nếu AI lỗi hoặc không thấy thì tự chuyển sang cách thường.
async function detectCorners(canvas) {
  for (const detector of ['ml', 'classical']) {
    try {
      const res = await scanDocument(canvas, { mode: 'detect', detector, ml: ML_ASSETS });
      if (res.success && res.corners) return res.corners;
    } catch (e) { console.error(e); }
  }
  return null;
}

// Làm phẳng giấy nhàu / cong: cắt vùng quanh 4 góc (chừa lề 3%), đưa cho mô hình UVDoc nắn phẳng,
// giữ mép trang theo khung 4 góc, rồi xén phần chừa ra ngoài khung.
// Trước v0.25.0 xén cố định 1,5% mỗi cạnh: cộng với lúc mô hình đặt mép lọt vào trong khung thì mất chữ sát mép (U27).
const EDGE_PAD = 0.005;     // mép trang được đặt ra ngoài khung 0,5%, rồi xén đúng chừng đó
const EDGE_MAX_OUT = 0.01;  // mô hình lấy thừa ra ngoài khung quá 1% (mặt bàn) thì kéo vào còn 1%: sau khi xén, mặt bàn lọt vào tối đa 0,5%
async function flattenWithModel(workCanvas, corners) {
  const pts = Object.values(corners);
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys);
  const x0 = Math.max(0, Math.min(...xs) - 0.03 * bw), y0 = Math.max(0, Math.min(...ys) - 0.03 * bh);
  const x1 = Math.min(workCanvas.width, Math.max(...xs) + 0.03 * bw);
  const y1 = Math.min(workCanvas.height, Math.max(...ys) + 0.03 * bh);
  const crop = document.createElement('canvas');
  crop.width = Math.round(x1 - x0); crop.height = Math.round(y1 - y0);
  crop.getContext('2d').drawImage(workCanvas, x0, y0, crop.width, crop.height, 0, 0, crop.width, crop.height);
  // Khung 4 góc là chuẩn: không để mô hình đặt mép trang lọt vào trong khung (mất chữ sát mép, U27).
  const grid = await predictGrid(crop);
  const quad = {};
  for (const k of Object.keys(corners)) quad[k] = { x: corners[k].x - x0, y: corners[k].y - y0 };
  fitGridToQuad(grid, crop.width, crop.height, quad, EDGE_PAD, EDGE_MAX_OUT);
  const flat = applyGrid(crop, grid);
  freeCanvas(crop);
  // Xén đúng phần đã chừa ra ngoài khung (EDGE_PAD), không ăn vào trang.
  const tx = Math.round(flat.width * EDGE_PAD), ty = Math.round(flat.height * EDGE_PAD);
  const out = document.createElement('canvas');
  out.width = flat.width - 2 * tx; out.height = flat.height - 2 * ty;
  out.getContext('2d').drawImage(flat, tx, ty, out.width, out.height, 0, 0, out.width, out.height);
  freeCanvas(flat);
  return out;
}

// Từ ảnh chụp + 4 góc → trang phẳng (lưu lại) → áp bộ lọc.
// Phần diện tích trang có màu thật (0..1). Đo trên ảnh thu nhỏ, sau khi khử ám màu của giấy / ánh đèn:
// giấy trắng dưới đèn vàng không bị tính là "có màu". Bỏ 6% sát mỗi mép vì ở đó có thể dính mặt bàn.
function colourShare(canvas) {
  const s = Math.min(1, COLOUR_SIDE / Math.max(canvas.width, canvas.height));
  const w = Math.max(8, Math.round(canvas.width * s)), h = Math.max(8, Math.round(canvas.height * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  freeCanvas(c);
  const x0 = Math.floor(w * 0.06), x1 = Math.ceil(w * 0.94), y0 = Math.floor(h * 0.06), y1 = Math.ceil(h * 0.94);
  // Màu của giấy = trung bình của 25% điểm sáng nhất.
  const hist = new Uint32Array(256);
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * w + x) * 4; hist[Math.max(d[i], d[i + 1], d[i + 2])]++; n++; }
  let cut = 255;
  for (let acc = 0; cut > 0; cut--) { acc += hist[cut]; if (acc >= n * 0.25) break; }
  let pr = 0, pg = 0, pb = 0, pn = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * w + x) * 4;
    if (Math.max(d[i], d[i + 1], d[i + 2]) >= cut) { pr += d[i]; pg += d[i + 1]; pb += d[i + 2]; pn++; }
  }
  if (!pn) return 0;
  const top = Math.max(pr, pg, pb) / pn || 1;
  const kr = top / (pr / pn || 1), kg = top / (pg / pn || 1), kb = top / (pb / pn || 1);
  let coloured = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * w + x) * 4;
    const r = d[i] * kr, gg = d[i + 1] * kg, b = d[i + 2] * kb;
    // Có màu rõ: kênh mạnh nhất hơn kênh yếu nhất từ COLOUR_CHROMA trở lên. Ám màu nhẹ của giấy / đèn và viền
    // màu quanh chữ đen (do máy ảnh) thường dưới mức này: hoá đơn mẫu chụp thật có 0% điểm vượt mức.
    if (Math.max(r, gg, b) - Math.min(r, gg, b) >= COLOUR_CHROMA) coloured++;
  }
  return coloured / n;
}
// release: trả bộ nhớ của ảnh chụp ngay khi đã làm phẳng xong (trước bước lọc, là bước tốn bộ nhớ nhất).
async function renderPage(page, workCanvas, release = false) {
  let flat = null;
  try {
  page.flattenNote = '';
  if (page.flatten) {
    try {
      busy(modelState('flatten', flattenReady(), FLATTEN_MB, { text: 'Straightening your document.' }));
      flat = await timed('flatten', () => flattenWithModel(workCanvas, page.corners));
      modelMark('flatten');
    } catch (e) {
      console.error(e);
      page.flattenNote = 'AI flattening failed, so a simple 4-corner crop was used.' + errDetail(e);
    }
  }
  if (!flat) {
    busy({ text: 'Straightening your document.' });
    const ex = await extractDocument(workCanvas, page.corners, { output: 'canvas' });
    if (!ex.success || !ex.output) throw new Error(ex.message || 'Could not straighten the page');
    flat = ex.output;
  }
  page.flatBlob = await timed('encodeFlat', () => canvasToBlob(flat, 0.95));
  page.textMask = null;
  // Tự chọn kiểu lọc theo chính trang này, cho tới khi người dùng tự chỉnh.
  page.colourShare = await timed('colourCheck', () => colourShare(flat));
  if (page.autoFilter) Object.assign(page, page.colourShare >= COLOUR_SHARE_MIN ? AUTO_COLOUR : AUTO_MONO);
  if (release) freeCanvas(workCanvas);
  await applyFilter(page, flat);
  } finally { freeCanvas(flat); }
}

async function ensureTextMask(page, canvas) {
  if (page.textMask) return;
  try {
    busy(modelState('text', textReady(), TEXT_MB, { text: 'Finding the text on the page.' }));
    page.textMask = await detectTextMask(canvas);
    modelMark('text');
    page.cleanNote = '';
  } catch (e) {
    console.error(e);
    page.textMask = null;
    page.cleanNote = 'Text areas could not be found, so this page was not auto-cleaned.' + errDetail(e);
  }
}

// Từ trang phẳng → xoay → (tìm vùng chữ) → lọc → ảnh kết quả.
async function applyFilter(page, flatCanvas) {
  const flat = flatCanvas || await timed('decodeFlat', () => blobToCanvas(page.flatBlob));
  const src = rotateCanvas(flat, page.rotation);
  let out = null;
  try {
  if (page.clean && page.filter !== 'original') await timed('textMask', () => ensureTextMask(page, src));
  busy({ text: 'Cleaning up the page.' });
  out = await timed('enhance', () => enhance(src, page.filter, page.strength, page.boost, page.clean ? page.textMask : null));
  page.resultBlob = await timed('encodeResult', () => canvasToBlob(out, 0.9));
  page.resultW = out.width; page.resultH = out.height;
  page.rev = (page.rev || 0) + 1; // mỗi lần dựng lại là một phiên bản mới của trang (để biết khi nào phải tạo lại file)
  // Ảnh nhỏ cho dải trang và màn hình sắp xếp: không bắt trình duyệt giải mã ảnh cỡ đầy đủ cho ô 40px.
  const ts = Math.min(1, 240 / Math.max(out.width, out.height));
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(out.width * ts)); small.height = Math.max(1, Math.round(out.height * ts));
  small.getContext('2d').drawImage(out, 0, 0, small.width, small.height);
  const smallBlob = await canvasToBlob(small, 0.7);
  freeCanvas(small);
  releasePage(page);
  page.thumbUrl = URL.createObjectURL(page.resultBlob);
  page.smallUrl = URL.createObjectURL(smallBlob);
  page.stale = false; // ảnh kết quả cỡ đầy đủ đã khớp với thiết lập hiện tại
  unsaved = true;
  } finally {
    if (out && out !== src) freeCanvas(out);
    if (src !== flat) freeCanvas(src);
    if (!flatCanvas) freeCanvas(flat);
  }
}

// ---------- Xem trước cỡ nhỏ khi chỉnh Filter (U25) ----------
// Kéo thanh trượt / đổi kiểu lọc chỉ dựng lại một bản nhỏ (cạnh dài PREVIEW_SIDE) để thấy kết quả nhanh.
// Trang được đánh dấu page.stale = "ảnh kết quả cỡ đầy đủ chưa khớp thiết lập"; bản đầy đủ được dựng lại
// trong renderFull() khi rời bảng Filter, khi phóng to, và LUÔN trước khi lưu. File lưu ra không bao giờ là bản nhỏ.
const PREVIEW_SIDE = 1400;
let preview = null; // { id, flat, rotation, canvas }: trang phẳng đã xoay và thu nhỏ của trang đang chỉnh
function dropPreview() { if (preview) freeCanvas(preview.canvas); preview = null; }
function previewReady(page) {
  const needMask = page.clean && page.filter !== 'original' && !page.textMask && !page.cleanNote;
  return !!preview && preview.id === page.id && preview.flat === page.flatBlob && preview.rotation === page.rotation && !needMask;
}
async function previewFilter(page) {
  if (!previewReady(page)) {
    dropPreview();
    const flat = await timed('decodeFlat', () => blobToCanvas(page.flatBlob));
    const src = rotateCanvas(flat, page.rotation);
    try {
      // Bản đồ chữ vẫn tìm trên ảnh cỡ đầy đủ, để bản xem trước và bản lưu dùng CÙNG một bản đồ.
      if (page.clean && page.filter !== 'original' && !page.textMask) await timed('textMask', () => ensureTextMask(page, src));
      const s = Math.min(1, PREVIEW_SIDE / Math.max(src.width, src.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(src.width * s)); c.height = Math.max(1, Math.round(src.height * s));
      c.getContext('2d', { willReadFrequently: true }).drawImage(src, 0, 0, c.width, c.height);
      preview = { id: page.id, flat: page.flatBlob, rotation: page.rotation, canvas: c };
    } finally {
      if (src !== flat) freeCanvas(src);
      freeCanvas(flat);
    }
  }
  const small = preview.canvas;
  const out = await timed('enhancePreview', () => enhance(small, page.filter, page.strength, page.boost, page.clean ? page.textMask : null));
  try {
    const blob = await timed('encodePreview', () => canvasToBlob(out, 0.85));
    const ts = Math.min(1, 240 / Math.max(out.width, out.height));
    const tiny = document.createElement('canvas');
    tiny.width = Math.max(1, Math.round(out.width * ts)); tiny.height = Math.max(1, Math.round(out.height * ts));
    tiny.getContext('2d').drawImage(out, 0, 0, tiny.width, tiny.height);
    const tinyBlob = await canvasToBlob(tiny, 0.7);
    freeCanvas(tiny);
    if (page.previewUrl) URL.revokeObjectURL(page.previewUrl);
    if (page.smallUrl) URL.revokeObjectURL(page.smallUrl);
    page.previewUrl = URL.createObjectURL(blob);
    page.smallUrl = URL.createObjectURL(tinyBlob);
    page.stale = true;
    unsaved = true;
  } finally { if (out !== small) freeCanvas(out); }
}
// Dựng lại bản cỡ đầy đủ cho các trang đang chỉ có bản xem trước. Ném lỗi nếu không dựng được.
async function renderFull(list) {
  const todo = list.filter((p) => p && p.stale);
  if (!todo.length) return;
  busy({ text: 'Cleaning up the page.' });
  await nextPaint();
  try {
    for (const p of todo) {
      busyScope = todo.length > 1 ? `Page ${pages.indexOf(p) + 1} of ${pages.length}` : '';
      await applyFilter(p, null);
    }
  } finally { busyScope = ''; }
  busy(null);
}

// ---------- Nhận ảnh mới: xử lý tự động, không bắt chỉnh góc ----------
function newPage(file) {
  return {
    id: nextId++, file,
    flatten: true, // luôn làm phẳng bằng AI; chỉ quay về kéo 4 góc khi AI lỗi
    filter: AUTO_COLOUR.filter, autoFilter: true, // autoFilter: ứng dụng còn được tự chọn kiểu lọc cho trang này
    clean: getPref('clean') === 'on',
    strength: AUTO_COLOUR.strength, boost: AUTO_COLOUR.boost, rotation: 0, colourShare: null,
    corners: null, cropNote: '', flattenNote: '', cleanNote: '',
  };
}
async function processInto(page) {
  busy({ text: 'Reading your photo.' });
  perf = {};
  const canvas = await timed('loadPhoto', () => loadWorkingCanvas(page.file));
  busy({ text: 'Finding the page edges.' });
  let corners = null;
  try {
    corners = await timed('findEdges', () => detectCorners(canvas));
    page.cropNote = corners ? '' : 'Page edges were not found, so the whole photo is used. Tap “Crop” to adjust.';
    page.corners = corners || fullCorners(canvas);
    await renderPage(page, canvas, true);
  } finally { freeCanvas(canvas); }
}
let working = false;
let rendering = false; // đang dựng lại một trang (lọc, xoay): không nhận thêm thao tác nặng, tránh chạy chồng hai lần
// Nhường một nhịp cho trình duyệt vẽ màn hình chờ trước khi vào bước tính toán dài (nếu không, trang chỉ đứng im).
function nextPaint() {
  return new Promise((resolve) => {
    let done = false;
    const go = () => { if (!done) { done = true; resolve(); } };
    requestAnimationFrame(() => setTimeout(go, 0));
    setTimeout(go, 120); // trang đang ẩn thì requestAnimationFrame không chạy
  });
}
async function addFiles(files, replaceIdx = null) {
  if (working || !files.length) return;
  working = true;
  let i = 0;
  try {
    for (; i < files.length; i++) {
      busyScope = files.length > 1 ? `Page ${i + 1} of ${files.length}` : '';
      const page = newPage(files[i]);
      if (replaceIdx !== null) { // chụp lại: giữ các lựa chọn của trang cũ
        const old = pages[replaceIdx];
        Object.assign(page, { filter: old.filter, clean: old.clean, strength: old.strength, boost: old.boost, flatten: old.flatten, autoFilter: false });
      }
      await processInto(page);
      if (replaceIdx !== null) {
        releasePage(pages[replaceIdx]);
        pages[replaceIdx] = page; cur = replaceIdx;
      } else { pages.push(page); cur = pages.length - 1; }
    }
    busyScope = '';
    busy(null);
    closeSheets();
    showReview();
  } catch (e) {
    busyScope = '';
    const rest = files.slice(i); // thử lại từ ảnh bị lỗi; các trang đã xong vẫn giữ
    if (pages.length) showReview();
    report(e, () => addFiles(rest, replaceIdx));
  } finally { working = false; }
}
for (const id of ['camStart', 'fileStart', 'camAdd', 'fileAdd', 'camRetake']) {
  // Safari chỉ giữ một ảnh trong ô chọn file → lấy ảnh ra ngay rồi xoá ô để chụp tiếp.
  $(id).addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    addFiles(files, id === 'camRetake' ? cur : null);
  });
}

// ---------- Màn hình xem trước tài liệu ----------
const ZOOMS = [1, 1.5, 2, 3, 4]; // 1 = thấy trọn trang
let zoom = 1;
function showReview() {
  if (!pages.length) { show('home'); return; }
  if (cur >= pages.length) cur = pages.length - 1;
  show('review');
  const p = pages[cur];
  $('pageCount').textContent = `Page ${cur + 1} of ${pages.length}`;
  const notes = [p.cropNote, p.flattenNote, p.clean ? p.cleanNote : ''].filter(Boolean);
  $('pageNote').textContent = notes.join(' ');
  $('pageNote').className = 'note' + (notes.length ? ' warn' : '');
  $('stageImg').src = p.previewUrl || p.thumbUrl; // đang chỉnh Filter thì hiện bản xem trước cỡ nhỏ
  $('toolSort').disabled = pages.length < 2; // một trang thì không có gì để sắp xếp
  queueNaming();
  if (isWide() && $('sheetMore').hidden) { syncFilterSheet(); $('sheetFilter').hidden = false; markTools(); }
  else if (!$('sheetFilter').hidden) syncFilterSheet(); // vuốt sang trang khác khi bảng Filter đang mở
  const strip = $('thumbs');
  strip.innerHTML = '';
  strip.hidden = pages.length < 2 || (!isWide() && (!$('sheetFilter').hidden || !$('sheetMore').hidden));
  pages.forEach((pg, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = i === cur ? 'active' : '';
    b.setAttribute('aria-label', `Page ${i + 1}`);
    if (i === cur) b.setAttribute('aria-current', 'true');
    b.innerHTML = `<img alt=""><span>${i + 1}</span>`;
    b.querySelector('img').src = pg.smallUrl || pg.thumbUrl;
    b.addEventListener('click', () => { cur = i; zoom = 1; showReview(); });
    strip.appendChild(b);
  });
  fitStage();
}
function fitStage() {
  // Trang nằm giữa vùng xem, cách mép 16px. Nếu ở mức "trọn trang" mà trang chạm tới ô phóng to
  // ở góc dưới phải thì chừa thêm chỗ để ô đó không che nội dung.
  const img = $('stageImg'), wrap = $('stageWrap'), box = $('stage'), ctl = $('zoomCtl');
  const iw = img.naturalWidth || 1, ih = img.naturalHeight || 1;
  const bw = wrap.clientWidth, bh = wrap.clientHeight, pad = 16;
  let fit = Math.min((bw - 2 * pad) / iw, (bh - 2 * pad) / ih), reserve = 0;
  if (zoom === 1) {
    const right = (bw + iw * fit) / 2, bottom = (bh + ih * fit) / 2;
    if (right > bw - pad - ctl.offsetWidth - 8 && bottom > bh - pad - ctl.offsetHeight - 8) {
      reserve = ctl.offsetHeight + pad;
      fit = Math.min((bw - 2 * pad) / iw, (bh - 2 * pad - reserve) / ih);
    }
  }
  box.style.paddingBottom = pad + reserve + 'px';
  img.style.width = Math.max(1, Math.floor(iw * fit * zoom)) + 'px';
  box.classList.toggle('zoomed', zoom !== 1);
  $('zoomPct').textContent = Math.round(zoom * 100) + '%';
  $('zoomOut').disabled = zoom <= ZOOMS[0];
  $('zoomIn').disabled = zoom >= ZOOMS[ZOOMS.length - 1];
  $('zoomFit').disabled = zoom === 1;
}
async function stepZoom(dir) {
  const i = Math.max(0, ZOOMS.indexOf(zoom));
  const next = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))];
  const p = pages[cur];
  // Phóng to là để soi kỹ: phải thấy đúng bản sẽ lưu, không phải bản xem trước cỡ nhỏ.
  if (next !== 1 && p && p.stale) {
    if (rendering || working) return;
    rendering = true;
    try { await renderFull([p]); zoom = next; showReview(); }
    catch (e) { report(e); }
    finally { rendering = false; }
    return;
  }
  zoom = next;
  fitStage();
}
$('stageImg').addEventListener('load', fitStage);
let wasWide = isWide();
window.addEventListener('resize', () => {
  if ($('review').hidden) return;
  // Qua ngưỡng rộng / hẹp: dựng lại màn hình để cột bên phải / bảng trượt vào đúng chỗ.
  if (isWide() !== wasWide) { wasWide = isWide(); if (!wasWide) closeSheets(); showReview(); return; }
  fitStage();
});
$('zoomIn').addEventListener('click', () => stepZoom(1));
$('zoomOut').addEventListener('click', () => stepZoom(-1));
$('zoomFit').addEventListener('click', () => { zoom = 1; fitStage(); });
$('homeBtn').addEventListener('click', () => { closeSheets(); show('home'); });
$('resumeBtn').addEventListener('click', showReview);
for (const id of ['newScanHome', 'newScanMore', 'newScanSave']) $(id).addEventListener('click', startNewScan);
// Vuốt ngang để đổi trang (khi không phóng to).
let touchX = null;
$('stage').addEventListener('touchstart', (e) => { touchX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
$('stage').addEventListener('touchend', (e) => {
  if (touchX === null || zoom !== 1) return;
  const dx = e.changedTouches[0].clientX - touchX;
  touchX = null;
  if (Math.abs(dx) < 60) return;
  const next = cur + (dx < 0 ? 1 : -1);
  if (next >= 0 && next < pages.length) { cur = next; showReview(); }
}, { passive: true });

// ---------- Bảng công cụ (hiện ngay trên thanh công cụ; nút của bảng đang mở được đánh dấu) ----------
// Màn hình rộng: công cụ nằm ở cột bên phải, cột Filter luôn mở (xem styles.css, U21).
function isWide() { return matchMedia('(min-width: 960px)').matches; }
function markTools() {
  $('toolFilter').setAttribute('aria-expanded', String(!$('sheetFilter').hidden));
  $('toolMore').setAttribute('aria-expanded', String(!$('sheetMore').hidden));
}
function openSheet(id) {
  if (!isWide()) $('thumbs').hidden = true;
  $('sheetFilter').hidden = id !== 'sheetFilter';
  $('sheetMore').hidden = id !== 'sheetMore';
  markTools();
  fitStage();
}
function closeSheets() {
  $('sheetFilter').hidden = true; $('sheetMore').hidden = true;
  markTools();
}
// Rời bảng Filter: nếu đã chọn "Apply to all pages" thì áp cho các trang còn lại trước.
async function finishFilter() {
  if ($('sheetFilter').hidden || !$('adjAll').checked || pages.length < 2) return;
  const src = pages[cur];
  for (let i = 0; i < pages.length; i++) {
    if (i === cur) continue;
    const p = pages[i];
    const same = p.filter === src.filter && p.strength === src.strength && p.boost === src.boost && p.clean === src.clean;
    p.autoFilter = false;
    if (same) continue; // đã giống rồi: không dựng lại
    Object.assign(p, { filter: src.filter, strength: src.strength, boost: src.boost, clean: src.clean });
    busyScope = `Page ${i + 1} of ${pages.length}`;
    await applyFilter(p, null);
  }
  busyScope = '';
  busy(null);
  $('adjAll').checked = false;
}
// Rời bảng công cụ: áp "Apply to all pages" nếu có, rồi dựng bản cỡ đầy đủ cho mọi trang đang chỉ có bản xem trước.
// Trả về false nếu có lỗi (đã báo cho người dùng) — nơi gọi cần ảnh đầy đủ (Save) thì phải dừng lại.
async function settlePages() {
  while (rendering) await new Promise((r) => setTimeout(r, 50)); // đợi bản xem trước đang dựng dở
  rendering = true;
  try {
    await finishFilter();
    dropPreview();
    await renderFull(pages);
    return true;
  } catch (e) { busyScope = ''; report(e); return false; }
  finally { rendering = false; }
}
async function leaveSheets() {
  const ok = await settlePages();
  closeSheets();
  return ok;
}

// Bộ lọc
// Bộ lọc
function syncFilterSheet() {
  const p = pages[cur];
  const chips = $('filterChips');
  chips.innerHTML = '';
  for (const [v, name] of Object.entries(FILTER_NAMES)) {
    const b = document.createElement('button');
    b.className = 'chip' + (v === p.filter ? ' active' : '');
    b.textContent = name;
    b.addEventListener('click', () => { if (rendering || working) return; pages[cur].filter = v; refilterCurrent(); });
    chips.appendChild(b);
  }
  $('adjStrength').value = Math.round(p.strength * 100);
  $('adjBoost').value = Math.round(p.boost * 100);
  $('adjClean').checked = p.clean;
  $('adjustRows').hidden = p.filter === 'original';
  $('adjAllBtn').disabled = pages.length < 2;
  $('rowBoost').hidden = p.filter === 'color';
}
async function refilterCurrent() {
  const p = pages[cur];
  if (rendering || working) { syncFilterSheet(); return; }
  rendering = true;
  p.strength = Number($('adjStrength').value) / 100;
  p.boost = Number($('adjBoost').value) / 100;
  p.clean = $('adjClean').checked;
  p.autoFilter = false; // người dùng đã tự chỉnh: ứng dụng không tự chọn lại cho trang này
  setPref('clean', p.clean ? 'on' : 'off');
  // Đang ở mức "thấy trọn trang": chỉ dựng bản xem trước cỡ nhỏ (nhanh). Đang phóng to: dựng bản đầy đủ như trước.
  const quick = zoom === 1;
  if (quick && previewReady(p)) $('stage').classList.add('pending'); // bản nhỏ dựng rất nhanh: chỉ làm mờ hình, không che cả màn hình
  else busy({ text: 'Cleaning up the page.' });
  await nextPaint();
  try {
    if (quick) await previewFilter(p); else await applyFilter(p, null);
    busy(null); showReview(); syncFilterSheet();
  } catch (e) { report(e); } finally { $('stage').classList.remove('pending'); rendering = false; }
}
$('toolFilter').addEventListener('click', async () => {
  if (!$('sheetFilter').hidden) { await leaveSheets(); showReview(); return; } // bấm lần nữa để đóng
  $('adjAll').checked = false; syncFilterSheet(); openSheet('sheetFilter');
});
for (const id of ['adjStrength', 'adjBoost', 'adjClean']) $(id).addEventListener('change', refilterCurrent);
$('filterDone').addEventListener('click', async () => { await leaveSheets(); showReview(); });
// Cột bên phải (màn hình rộng): áp ngay kiểu lọc của trang đang xem cho mọi trang, không cần đóng bảng.
$('adjAllBtn').addEventListener('click', async () => {
  if (rendering || working) return;
  $('adjAll').checked = true;
  rendering = true;
  try { await finishFilter(); } catch (e) { busyScope = ''; report(e); } finally { rendering = false; }
  $('adjAll').checked = false;
  showReview();
});

// Khác
$('toolMore').addEventListener('click', async () => {
  if (!$('sheetMore').hidden) { closeSheets(); showReview(); return; }
  if (!(await settlePages())) return;
  openSheet('sheetMore');
});
$('moreClose').addEventListener('click', () => { closeSheets(); showReview(); });
$('deletePage').addEventListener('click', () => {
  if (!confirm(`Delete page ${cur + 1}?`)) return;
  const [gone] = pages.splice(cur, 1);
  releasePage(gone);
  dropPreview();
  if (!pages.length) { resetSession(); closeSheets(); resetSaveResult(); show('home'); return; } // hết trang = hết lượt quét
  unsaved = true;
  closeSheets(); showReview();
});

// Xoay 90° theo chiều kim đồng hồ
$('toolRotate').addEventListener('click', async () => {
  if (rendering || working) return; // bấm đúp không chạy chồng hai lần
  rendering = true;
  const p = pages[cur], before = { rotation: p.rotation, textMask: p.textMask };
  p.rotation = (p.rotation + 90) % 360;
  p.textMask = null; // vùng chữ phải tìm lại theo hướng mới
  busy({ text: 'Cleaning up the page.' });
  await nextPaint();
  try { await applyFilter(p, null); busy(null); showReview(); }
  catch (e) { Object.assign(p, before); report(e); } // lỗi thì trả lại hướng cũ
  finally { rendering = false; }
});

// ---------- Cắt (chỉnh 4 góc) ----------
let cropState = null; // { editor, canvas }
$('toolCrop').addEventListener('click', async () => {
  await leaveSheets();
  const p = pages[cur];
  try {
    busy({ text: 'Reading your photo.' });
    const canvas = await loadWorkingCanvas(p.file);
    show('crop');
    $('cropInfo').textContent = 'Drag the dots onto the 4 corners of the page, then tap “Done”.';
    const host = $('editorHost');
    host.innerHTML = '';
    const editor = createCornerEditor({
      container: host, image: canvas, corners: p.corners,
      magnifier: { zoom: 2, size: 110 },
      toolbar: { enabled: false }, // dùng nút có chữ của mình thay cho nút chỉ có hình
      // Vàng thương hiệu cho khung và tay nắm khi cắt (đọc từ styles.css để màu chỉ khai báo một chỗ).
      theme: { accent: getComputedStyle(document.documentElement).getPropertyValue('--highlight').trim() || '#E9B746' },
    });
    cropState = { editor, canvas };
    busy(null);
  } catch (e) { report(e); showReview(); }
});
function closeCrop() {
  if (cropState) {
    try { cropState.editor.destroy(); } catch (_) { /* đã huỷ */ }
    freeCanvas(cropState.canvas);
  }
  cropState = null;
  $('editorHost').innerHTML = '';
  showReview();
}
$('cropCancel').addEventListener('click', closeCrop);
$('cropNone').addEventListener('click', () => cropState && cropState.editor.setCorners(fullCorners(cropState.canvas)));
$('cropAuto').addEventListener('click', async () => {
  if (!cropState) return;
  try {
    busy({ text: 'Finding the page edges.' });
    const c = await detectCorners(cropState.canvas);
    busy(null);
    if (c) cropState.editor.setCorners(c);
    else $('cropInfo').textContent = 'Page edges were not found. Drag the 4 corners by hand.';
  } catch (e) { report(e); }
});
$('cropDone').addEventListener('click', async () => {
  if (!cropState) return;
  const p = pages[cur];
  try {
    p.corners = cropState.editor.getCorners();
    p.cropNote = '';
    await renderPage(p, cropState.canvas);
    busy(null);
    closeCrop();
  } catch (e) { report(e); }
});

// ---------- Sắp xếp: giữ và kéo ----------
$('toolSort').addEventListener('click', async () => {
  await leaveSheets();
  const grid = $('sortGrid');
  grid.innerHTML = '';
  pages.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'sort-item';
    d.dataset.id = p.id;
    d.innerHTML = `<img alt="Page ${i + 1}"><span>${i + 1}</span>`;
    d.querySelector('img').src = p.smallUrl || p.thumbUrl;
    grid.appendChild(d);
  });
  show('sort');
});
function renumberSort() {
  [...$('sortGrid').children].forEach((el, i) => { el.querySelector('span').textContent = i + 1; });
}
let dragEl = null;
$('sortGrid').addEventListener('pointerdown', (e) => {
  const item = e.target.closest('.sort-item');
  if (!item) return;
  dragEl = item;
  item.classList.add('drag');
  try { item.setPointerCapture(e.pointerId); } catch (_) { /* không bắt buộc */ }
});
$('sortGrid').addEventListener('pointermove', (e) => {
  if (!dragEl) return;
  const over = document.elementFromPoint(e.clientX, e.clientY);
  const target = over && over.closest('.sort-item');
  if (!target || target === dragEl) return;
  const items = [...$('sortGrid').children];
  if (items.indexOf(dragEl) < items.indexOf(target)) target.after(dragEl); else target.before(dragEl);
  renumberSort();
});
function endDrag() { if (dragEl) dragEl.classList.remove('drag'); dragEl = null; }
$('sortGrid').addEventListener('pointerup', endDrag);
$('sortGrid').addEventListener('pointercancel', endDrag);
$('sortDone').addEventListener('click', () => {
  const curId = pages[cur].id;
  const order = [...$('sortGrid').children].map((el) => Number(el.dataset.id));
  pages.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  unsaved = true;
  cur = pages.findIndex((p) => p.id === curId);
  showReview();
});

// ---------- Lưu tài liệu ----------
// Màn hình lưu (U19): hai định dạng (PDF, JPG); cách giao file tự chọn theo máy.
//  - Điện thoại (chia sẻ được file + dùng ngón tay): mở bảng chia sẻ của máy.
//  - Máy tính: tải về qua trình duyệt.
// Ba việc độc lập: tạo file, cất một bản vào My scans, giao file ra ngoài.
let saveFormat = null, saveUrls = [], saveFiles = [], saveBusy = false, saveFailed = false, saveKey = '';
let sessionName = '';                                   // tên của lượt quét này; giữ tới khi bắt đầu lượt mới
let scanId = '';                                        // mã của lượt quét: danh tính của tài liệu trong My scans (không dùng tên file)
let lastKept = false, savedName = '';                   // lần cất gần nhất vào My scans có thành công không; tên đã dùng
let formatChosen = false;                               // người dùng đã tự chọn định dạng trong lượt quét này chưa
let pdfCache = { key: '', blob: null, promise: null };  // PDF đã tạo, dùng lại khi các trang không đổi
// Tên mặc định: <Loại giấy tờ hoặc "Scan">_<ngày quét>_<giờ quét>. Ngày giờ là lúc quét, chốt một lần cho cả lượt quét.
let sessionStamp = '';
function scanStamp() {
  if (!sessionStamp) {
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    sessionStamp = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`;
  }
  return sessionStamp;
}
function suggestedType() { return naming.type && naming.key === namingKey() ? naming.type : null; }
function defaultName() { return `${suggestedType() || 'Scan'}_${scanStamp()}`; }

// ---- Gợi ý loại giấy tờ (U23): đọc chữ trang đầu ở nền, không chặn việc gì. Lỗi thì lặng lẽ dùng tên "Scan_…". ----
let naming = { key: '', type: null, running: false, timer: 0 };
let nameEdited = false; // người dùng đã tự gõ tên: không bao giờ ghi đè
let nameLocked = false; // đã lưu một lần với tên này: không tự đổi nữa trong lượt quét
function namingKey() { const p = pages[0]; return p && p.flatBlob ? `${p.id}:${p.flatBlob.size}:${p.rotation}` : ''; }
function queueNaming() {
  clearTimeout(naming.timer);
  if (nameEdited || nameLocked || !pages.length) return;
  const key = namingKey();
  if (!key || naming.key === key || naming.running) return;
  naming.timer = setTimeout(runNaming, 800); // chờ màn hình xem trước yên rồi mới đọc
}
async function runNaming() {
  const key = namingKey();
  if (!key || naming.running || nameEdited || nameLocked) return;
  if (working || rendering) { naming.timer = setTimeout(runNaming, 800); return; } // đang xử lý trang: đợi xong rồi mới đọc chữ
  naming.running = true;
  let type = null;
  try { type = await suggestDocType(pages[0].resultBlob); }
  catch (e) { console.warn('Name suggestion skipped:', e); }
  naming.running = false;
  if (key !== namingKey()) { queueNaming(); return; } // trang đã đổi trong lúc đọc: bỏ kết quả cũ
  naming.key = key; naming.type = type;
  applySuggestedName();
}
// Đưa tên gợi ý vào ô tên nếu người dùng chưa đụng tới và chưa có lần lưu nào đang / đã chạy.
function applySuggestedName() {
  if (nameEdited || nameLocked || saveBusy) return;
  sessionName = defaultName();
  if (!$('save').hidden) { $('saveName').value = sessionName; resetSaveResult(); }
}
function cleanName() {
  const n = $('saveName').value.trim().replace(/\.(pdf|jpe?g)$/i, '').replace(/[\\/:*?"<>|]+/g, '-');
  return n || defaultName();
}
function canShareFiles() {
  try { return !!(navigator.share && navigator.canShare && navigator.canShare({ files: [new File([new Blob(['x'])], 'x.jpg', { type: 'image/jpeg' })] })); }
  catch (_) { return false; }
}
// Không dựa vào bề rộng màn hình: "điện thoại" = chia sẻ được file VÀ dùng ngón tay là chính (không có chuột).
function deliveryMode() {
  const touch = matchMedia('(pointer: coarse)').matches && !matchMedia('(hover: hover)').matches;
  return touch && canShareFiles() ? 'share' : 'download';
}
// Chữ "Save to Photos" chỉ dùng trên iPhone / iPad, nơi bảng chia sẻ có "Save Image".
function isApplePhone() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function contentKey() { return pages.map((p) => `${p.id}:${p.rev}`).join('|'); }
// "Chữ ký" của lần lưu: đổi tên, đổi định dạng hay đổi trang thì là một lần lưu khác.
function saveSignature() { return [saveFormat, cleanName(), contentKey()].join('|'); }
function pdfReady() { return !!pdfCache.blob && pdfCache.key === contentKey(); }
function ensurePdf() {
  const key = contentKey();
  if (pdfCache.key !== key) {
    const c = { key, blob: null, promise: null };
    c.promise = buildPdf().then((blob) => { c.blob = blob; return blob; });
    c.promise.catch(() => { if (pdfCache === c) pdfCache = { key: '', blob: null, promise: null }; });
    pdfCache = c;
  }
  return pdfCache.promise;
}
function jpgFiles(name) {
  return pages.map((p, i) => new File([p.resultBlob],
    pages.length === 1 ? `${name}.jpg` : `${name}-${String(i + 1).padStart(2, '0')}.jpg`, { type: 'image/jpeg' }));
}
// File sẵn có NGAY (không chờ): JPG luôn có; PDF chỉ có khi đã tạo xong. Cần cho bảng chia sẻ,
// vì Safari chỉ cho mở bảng chia sẻ ngay trong lần bấm.
function filesNow(name) {
  if (saveFormat === 'jpg') return jpgFiles(name);
  return pdfReady() ? [new File([pdfCache.blob], name + '.pdf', { type: 'application/pdf' })] : null;
}
async function filesWhenReady(name) {
  if (saveFormat === 'jpg') return jpgFiles(name);
  return [new File([await ensurePdf()], name + '.pdf', { type: 'application/pdf' })];
}
// Điện thoại + PDF: tạo sẵn PDF khi mở màn hình / chọn thẻ PDF, để lúc bấm nút là mở được bảng chia sẻ ngay.
function prepareForShare() {
  if (!pages.length || saveFormat !== 'pdf' || deliveryMode() !== 'share' || pdfReady()) return;
  updateSaveForm();
  ensurePdf().then(() => updateSaveForm(), (e) => {
    console.error(e);
    saveFailed = true;
    $('saveError').textContent = 'The file could not be created. ' + (e && e.message ? e.message : '');
    $('saveError').hidden = false;
    updateSaveForm();
  });
}
function updateSaveForm() {
  if (!pages.length || !saveFormat) return;
  const n = pages.length, pdf = saveFormat === 'pdf', files = pdf ? 1 : n;
  const mode = deliveryMode();
  const waitingPdf = mode === 'share' && pdf && !pdfReady() && !saveFailed && !saveBusy;
  $('saveExt').textContent = pdf ? '.pdf' : '.jpg';
  $('sumFiles').textContent = `${files} ${files === 1 ? 'file' : 'files'}`;
  $('sumPages').textContent = `${n} ${n === 1 ? 'page' : 'pages'}`;
  // JPG: kích thước thật. PDF: chưa tạo thì ước lượng bằng tổng các trang (ghi rõ "about").
  const pageBytes = pages.reduce((t, p) => t + p.resultBlob.size, 0);
  $('sumSize').textContent = !pdf ? fmtSize(pageBytes) : pdfReady() ? fmtSize(pdfCache.blob.size) : `about ${fmtSize(pageBytes)}`;
  $('saveGoLabel').textContent = saveBusy ? 'Getting your files ready…' : saveFailed ? 'Try again'
    : waitingPdf ? 'Creating PDF…'
    : mode === 'share' ? (pdf ? 'Save or share PDF' : isApplePhone() ? 'Save to Photos' : 'Save or share images')
    : pdf ? 'Download PDF' : n === 1 ? 'Download JPG' : 'Download images';
  $('saveGo').querySelector('use').setAttribute('href', mode === 'share' ? '#i-share' : '#i-download');
  $('saveGo').disabled = saveBusy || waitingPdf;
  // Đang lưu thì khoá tên, định dạng và nút quay lại, để file đang tạo không bị ghi nhầm loại.
  document.querySelectorAll('input[name="format"]').forEach((r) => { r.disabled = saveBusy; });
  $('saveName').disabled = saveBusy; $('saveBack').disabled = saveBusy;
  $('saveGo').setAttribute('aria-busy', String(saveBusy || waitingPdf));
  const hint = mode === 'share' && !pdf && isApplePhone() ? 'Choose “Save Image” in the share menu.' : '';
  $('saveHint').textContent = hint;
  $('saveInfo').hidden = !$('saveResult').hidden;
  $('nameHint').hidden = !(suggestedType() && !nameEdited && $('saveName').value === defaultName());
}
function resetSaveResult() {
  saveUrls.forEach((u) => URL.revokeObjectURL(u));
  saveUrls = []; saveFiles = []; saveKey = ''; saveFailed = false;
  $('saveResult').hidden = true;
  $('saveKept').textContent = '';
  $('saveError').hidden = true;
  updateSaveForm();
}
$('saveBtn').addEventListener('click', async () => {
  // File lưu ra phải là bản cỡ đầy đủ: nếu không dựng được thì không sang màn hình lưu.
  if (!(await leaveSheets()) || pages.some((p) => p.stale)) { showReview(); return; }
  // Mặc định theo số trang (chủ sản phẩm 2026-11-28): một trang rời -> JPG; nhiều trang ghép lại -> PDF.
  // Khi người dùng đã tự chọn định dạng trong lượt quét này thì giữ lựa chọn đó.
  if (!formatChosen) saveFormat = pages.length > 1 ? 'pdf' : 'jpg';
  document.querySelectorAll('input[name="format"]').forEach((r) => { r.checked = r.value === saveFormat; });
  if (!sessionName || (!nameEdited && !nameLocked)) sessionName = defaultName();
  $('saveName').value = sessionName;
  resetSaveResult();
  show('save');
  prepareForShare();
});
$('saveBack').addEventListener('click', () => { resetSaveResult(); showReview(); });
$('saveName').addEventListener('input', () => { sessionName = $('saveName').value; nameEdited = true; resetSaveResult(); });
document.querySelectorAll('input[name="format"]').forEach((r) => r.addEventListener('change', () => {
  if (r.checked) { saveFormat = r.value; formatChosen = true; resetSaveResult(); prepareForShare(); }
}));
async function buildPdf() {
  const { jsPDF } = window.jspdf;
  let doc = null;
  for (const p of pages) {
    const bytes = new Uint8Array(await p.resultBlob.arrayBuffer());
    const landscape = p.resultW > p.resultH;
    // Khổ theo chiều rộng A4 (210 mm), hoặc chiều dài A4 (297 mm) nếu trang nằm ngang.
    const pw = landscape ? 297 : 210;
    const ph = (pw * p.resultH) / p.resultW;
    const orient = landscape ? 'l' : 'p';
    if (!doc) doc = new jsPDF({ unit: 'mm', format: [pw, ph], orientation: orient, compress: true });
    else doc.addPage([pw, ph], orient);
    doc.addImage(bytes, 'JPEG', 0, 0, pw, ph, undefined, 'NONE');
  }
  return doc.output('blob');
}
// Ghi nhận bộ file của lần lưu này: tạo đường tải dự phòng và cất một bản vào My scans.
// Cùng một "chữ ký" thì không làm lại (không tạo mục trùng khi bấm lại).
async function commitFiles(files, name, sig) {
  if (saveKey === sig) return;
  saveUrls.forEach((u) => URL.revokeObjectURL(u));
  saveUrls = [];
  saveFiles = files;
  const links = $('saveLinks');
  links.innerHTML = '';
  for (const f of saveFiles) {
    const url = URL.createObjectURL(f);
    saveUrls.push(url);
    const a = document.createElement('a');
    a.className = 'btn'; a.href = url; a.download = f.name;
    const label = document.createElement('span');
    label.className = 'mono';
    label.textContent = f.name;
    a.setAttribute('aria-label', `Download ${f.name}`);
    a.append(icon('download'), label);
    links.appendChild(a);
  }
  savedName = name;
  nameLocked = true; // từ đây tên không tự đổi nữa trong lượt quét này
  lastKept = await keepInLibrary(name);
  saveKey = sig;
  // Chỉ coi là "đã lưu" khi bản trong My scans cất được; nếu không thì vẫn giữ cảnh báo rời trang.
  // Kể cả khi một bản cũ hơn đã được cất: bản hiện tại chưa cất được thì vẫn là "chưa lưu".
  unsaved = !lastKept;
}
function shareText(state) {
  // Ứng dụng không biết người dùng đã chọn gì trong bảng chia sẻ, nên không nói "đã lưu".
  return state === 'done'
    ? (saveFormat === 'jpg' && isApplePhone()
      ? 'Share menu closed. If you chose “Save Image”, your pages are now in Photos.'
      : 'Share menu closed. Your file went wherever you chose there.')
    : state === 'cancelled' ? 'Nothing was shared. Tap the button to try again.'
    : 'Sharing is not available right now. Tap the button to try again, or download below.';
}
// Mở bảng chia sẻ với bộ file đã có. Phải được gọi NGAY trong lần bấm.
async function shareFiles(files) {
  if (!navigator.canShare({ files })) return 'failed';
  try { await navigator.share({ files }); return 'done'; }
  catch (e) { if (e.name === 'AbortError') return 'cancelled'; console.error(e); return 'failed'; }
}
// Bắt đầu tải các file đã tạo. Không nói "đã tải xong": trình duyệt mới chỉ bắt đầu tải.
async function startDownloads(say) {
  const click = (i) => { const a = document.createElement('a'); a.href = saveUrls[i]; a.download = saveFiles[i].name; a.click(); };
  if (saveFiles.length === 1) {
    click(0);
    say('Your download has started. If nothing happened, tap “Download again”.');
    return;
  }
  // Nhiều ảnh: tải lần lượt (cách nhau một nhịp để trình duyệt không bỏ sót). Trình duyệt có thể hỏi cho phép.
  for (let i = 0; i < saveFiles.length; i++) {
    say(`Starting download ${i + 1} of ${saveFiles.length}…`);
    click(i);
    await new Promise((r) => setTimeout(r, 350));
  }
  say(`${saveFiles.length} downloads started. If your browser asked, allow multiple downloads. Any image that did not arrive can be downloaded below.`);
}
// Màn hình kết quả (U20). "All set!" chỉ xác nhận bản trong My scans, không xác nhận việc giao file ra ngoài.
function showDone(status) {
  const n = pages.length, mode = deliveryMode(), pdf = saveFormat === 'pdf', k = saveFiles.length;
  $('doneHead').classList.toggle('warned', !lastKept);
  $('doneHead').querySelector('use').setAttribute('href', lastKept ? '#i-check-circle' : '#i-alert');
  $('doneTitle').textContent = lastKept ? 'All set!' : 'Your file is ready';
  $('doneKept').textContent = lastKept ? 'A copy is saved in My scans.' : 'Couldn’t keep a copy in My scans. Save your file before leaving.';
  $('doneRetryKeep').hidden = lastKept;
  $('doneName').textContent = k === 1 ? saveFiles[0].name : `${saveFiles[0].name} … ${saveFiles[k - 1].name}`;
  const size = fmtSize(saveFiles.reduce((t, f) => t + f.size, 0));
  $('doneMeta').textContent = [pdf ? 'PDF' : 'JPG', k > 1 ? `${k} files` : '', `${n} ${n === 1 ? 'page' : 'pages'}`, size].filter(Boolean).join(' · ');
  $('doneAgainLabel').textContent = mode === 'share'
    ? (pdf ? 'Save or share PDF' : isApplePhone() ? 'Save to Photos' : 'Save or share images') : 'Download again';
  $('doneAgain').querySelector('use').setAttribute('href', mode === 'share' ? '#i-share' : '#i-download');
  const links = $('doneLinks');
  links.innerHTML = '';
  saveFiles.forEach((f, i) => {
    const a = document.createElement('a');
    a.className = 'btn'; a.href = saveUrls[i]; a.download = f.name;
    const label = document.createElement('span');
    label.className = 'mono';
    label.textContent = f.name;
    a.setAttribute('aria-label', `Download ${f.name}`);
    a.append(icon('download'), label);
    links.appendChild(a);
  });
  links.hidden = !(mode === 'download' && k > 1); // tải riêng từng ảnh: chỉ hiện khi cần
  $('doneStatus').textContent = status || '';
  show('done');
}
let doneBusy = false;
$('doneAgain').addEventListener('click', async () => {
  if (doneBusy || !saveFiles.length) return;
  doneBusy = true; $('doneAgain').disabled = true;
  try {
    if (deliveryMode() === 'share') {
      const state = await shareFiles(saveFiles); // gọi ngay trong lần bấm
      $('doneStatus').textContent = shareText(state);
      if (state === 'failed') $('doneLinks').hidden = false;
    } else {
      await startDownloads((t) => { $('doneStatus').textContent = t; });
    }
  } finally { doneBusy = false; $('doneAgain').disabled = false; }
});
$('doneRetryKeep').addEventListener('click', async () => {
  $('doneRetryKeep').disabled = true;
  lastKept = await keepInLibrary(savedName);
  if (lastKept) unsaved = false;
  $('doneRetryKeep').disabled = false;
  showDone($('doneStatus').textContent);
});
$('doneBack').addEventListener('click', () => { updateSaveForm(); show('save'); });
$('doneNew').addEventListener('click', startNewScan);
$('doneLibrary').addEventListener('click', showLibrary);
$('saveGo').addEventListener('click', async () => {
  if (saveBusy) return; // đang chạy thì không nhận thêm lần bấm
  const mode = deliveryMode();
  const name = cleanName(), sig = saveSignature(); // chốt tên và nội dung cho lần lưu này
  saveBusy = true; saveFailed = false;
  $('saveError').hidden = true;
  try {
    if (mode === 'share') {
      // Phải mở bảng chia sẻ NGAY trong lần bấm (trước mọi việc chờ khác), nếu không Safari sẽ từ chối.
      const files = filesNow(name);
      if (!files) {
        // PDF chưa sẵn (lần tạo trước lỗi): tạo lại, rồi để người dùng bấm lần nữa.
        updateSaveForm();
        await ensurePdf();
        return;
      }
      const shared = await shareFiles(files);
      updateSaveForm();
      await commitFiles(files, name, sig);
      if (shared === 'done') { showDone(shareText('done')); return; }
      // Đóng bảng chia sẻ hoặc chia sẻ không chạy: ở lại màn hình lưu, không báo "All set!", không tự tải về.
      $('saveDoneText').textContent = shareText(shared);
      $('saveLinks').hidden = shared !== 'failed'; // đường tải dự phòng chỉ hiện khi chia sẻ không chạy
      $('saveResult').hidden = false;
      return;
    }
    updateSaveForm();
    const files = await filesWhenReady(name);
    await commitFiles(files, name, sig);
    showDone('');
    await startDownloads((t) => { $('doneStatus').textContent = t; });
  } catch (e) {
    console.error(e);
    saveFailed = true;
    $('saveError').textContent = 'The file could not be created. ' + (e && e.message ? e.message : '');
    $('saveError').hidden = false;
  } finally {
    saveBusy = false;
    updateSaveForm();
  }
});

// ---------- Kho bản quét đã lưu trên máy ("My scans") ----------
// Mỗi lần tạo file, file thành phẩm được cất vào kho trên chính máy này. Không cất ảnh chụp gốc.
async function makeThumb(blob) {
  const img = await blobToImage(blob);
  const s = Math.min(1, 240 / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.naturalWidth * s)); c.height = Math.max(1, Math.round(img.naturalHeight * s));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  const out = await canvasToBlob(c, 0.8);
  freeCanvas(c);
  return out;
}
async function keepInLibrary(name) {
  try {
    if (!scanId) scanId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    await saveScan({
      scanId, name, format: saveFormat, pages: pages.length,
      files: saveFiles.map((f) => ({ name: f.name, type: f.type, blob: f.slice(0, f.size, f.type) })),
      thumb: await makeThumb(pages[0].resultBlob),
    });
    requestPersistence();
    $('saveKept').textContent = 'A copy is saved in My scans.';
    return true;
  } catch (e) {
    console.error(e);
    $('saveKept').textContent = 'Couldn’t keep a copy in My scans. Save your file before leaving.';
    return false;
  }
}
function fmtSize(bytes) { return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`; }
let libraryUrls = [];
async function showLibrary() {
  show('library');
  libraryUrls.forEach((u) => URL.revokeObjectURL(u));
  libraryUrls = [];
  const list = $('libraryList');
  list.innerHTML = '';
  let items = [];
  try { items = await listScans(); }
  catch (e) { $('libraryEmpty').hidden = false; $('libraryEmpty').textContent = 'Saved scans are not available in this browser.'; return; }
  $('libraryEmpty').hidden = items.length > 0;
  for (const it of items) {
    const li = document.createElement('li');
    li.className = 'library-item';
    const img = document.createElement('img');
    img.alt = '';
    if (it.thumb) { const u = URL.createObjectURL(it.thumb); libraryUrls.push(u); img.src = u; }
    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('strong');
    title.textContent = it.name;
    const meta = document.createElement('span');
    const date = new Date(it.updatedAt || it.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    meta.textContent = `${it.format.toUpperCase()} · ${it.pages} ${it.pages === 1 ? 'page' : 'pages'} · ${fmtSize(it.size)} · ${date}`;
    info.append(title, meta);
    const row = document.createElement('div');
    row.className = 'row';
    const files = it.files.map((f) => new File([f.blob], f.name, { type: f.type }));
    const urls = files.map((f) => { const u = URL.createObjectURL(f); libraryUrls.push(u); return u; });
    const label = (text) => Object.assign(document.createElement('span'), { textContent: text });
    // Xem: ảnh JPG mở ngay trong ứng dụng; PDF mở bằng trình xem PDF của trình duyệt (thẻ mới).
    let view;
    if (it.format === 'pdf') {
      view = document.createElement('a');
      view.href = urls[0]; view.target = '_blank'; view.rel = 'noopener';
    } else {
      view = document.createElement('button');
      view.type = 'button';
      view.addEventListener('click', () => openViewer(it, files, urls));
      img.addEventListener('click', () => openViewer(it, files, urls));
      img.classList.add('clickable');
    }
    view.className = 'btn primary';
    view.setAttribute('aria-label', `View ${it.name}`);
    view.append(icon('eye'), label('View'));
    row.appendChild(view);
    // Tải: một nút cho cả mục (nhiều ảnh thì tải lần lượt, như ở màn hình lưu).
    const dl = document.createElement('button');
    dl.className = 'btn'; dl.type = 'button';
    dl.setAttribute('aria-label', `Download ${it.name}`);
    dl.append(icon('download'), label('Download'));
    dl.addEventListener('click', async () => {
      dl.disabled = true;
      for (let k = 0; k < files.length; k++) {
        const a = document.createElement('a');
        a.href = urls[k]; a.download = files[k].name;
        a.click();
        if (files.length > 1) await new Promise((r) => setTimeout(r, 350));
      }
      dl.disabled = false;
    });
    row.appendChild(dl);
    if (navigator.canShare && navigator.canShare({ files })) {
      const share = document.createElement('button');
      share.className = 'btn'; share.type = 'button';
      share.append(icon('share'), label('Share'));
      share.addEventListener('click', async () => {
        try { await navigator.share({ files, title: it.name }); } catch (e) { if (e.name !== 'AbortError') report(e); }
      });
      row.appendChild(share);
    }
    const del = document.createElement('button');
    del.className = 'btn icon-only'; del.type = 'button';
    del.setAttribute('aria-label', `Delete ${it.name}`);
    del.appendChild(icon('trash'));
    del.addEventListener('click', async () => {
      if (!confirm(`Delete “${it.name}” from My scans? Files you already saved elsewhere are not affected. This cannot be undone.`)) return;
      try { await deleteScan(it.id); showLibrary(); } catch (e) { report(e); }
    });
    row.appendChild(del);
    li.append(img, info, row);
    list.appendChild(li);
  }
}
// Xem các trang của một mục JPG đã lưu.
function openViewer(it, files, urls) {
  $('viewerTitle').textContent = it.name;
  $('viewerMeta').textContent = `${files.length} ${files.length === 1 ? 'page' : 'pages'} · ${fmtSize(it.size)}`;
  const box = $('viewerPages');
  box.innerHTML = '';
  files.forEach((f, i) => {
    const fig = document.createElement('figure');
    const im = document.createElement('img');
    im.src = urls[i]; im.alt = `Page ${i + 1} of ${files.length}`; im.loading = 'lazy';
    // Mặc định trang vừa trọn màn hình; bấm để phóng to bằng bề rộng (đọc chữ nhỏ), bấm lần nữa để thu lại.
    im.addEventListener('click', () => { im.classList.toggle('zoomed'); if (im.classList.contains('zoomed')) fig.scrollIntoView({ block: 'start' }); });
    const cap = document.createElement('figcaption');
    const n = document.createElement('span');
    n.textContent = `Page ${i + 1} of ${files.length}`;
    const a = document.createElement('a');
    a.className = 'btn'; a.href = urls[i]; a.download = f.name;
    a.setAttribute('aria-label', `Download page ${i + 1}`);
    a.append(icon('download'), Object.assign(document.createElement('span'), { textContent: 'Download' }));
    cap.append(n, a);
    fig.append(im, cap);
    box.appendChild(fig);
  });
  show('viewer');
  box.scrollTop = 0;
}
$('viewerBack').addEventListener('click', () => show('library'));
$('libraryBtn').addEventListener('click', showLibrary);
$('libraryBack').addEventListener('click', () => {
  libraryUrls.forEach((u) => URL.revokeObjectURL(u));
  libraryUrls = [];
  $('libraryList').innerHTML = '';
  show('home');
});

$('errorClose').addEventListener('click', () => { $('errorBox').hidden = true; errorRetry = null; });
$('errorRetry').addEventListener('click', () => { const again = errorRetry; $('errorBox').hidden = true; errorRetry = null; if (again) again(); });

show('home');

// Dùng khi kiểm thử trên máy tính (đưa ảnh mẫu vào mà không cần camera).
// Chỉ bật khi chạy trên chính máy tính; bản trên mạng không có lối này.
if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) window.__scanner = { addFiles, pages, enhance, get perf() { return perf; }, resetPerf() { perf = {}; }, get naming() { return naming; }, get scanId() { return scanId; }, get cur() { return cur; }, get saveFiles() { return saveFiles; }, get unsaved() { return unsaved; } };
