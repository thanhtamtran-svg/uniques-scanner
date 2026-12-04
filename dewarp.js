// Làm phẳng giấy nhàu / cong bằng mô hình UVDoc (ETH Zurich, SIGGRAPH Asia 2023).
// Mô hình nhìn ảnh thu nhỏ 496×720 và trả về một lưới 45×31 điểm: mỗi điểm của trang phẳng
// nằm ở đâu trên ảnh chụp. Ta phóng lưới đó lên và lấy mẫu từ ảnh gốc, nên giữ được độ nét.
// Mô hình (~32 MB) và bộ chạy (~11 MB) chỉ tải khi dùng lần đầu.
// Nguồn: https://arxiv.org/abs/2302.02887 · bản ONNX: huggingface.co/fredcallagan/uvdoc-grid-onnx

const IN_W = 496, IN_H = 720, GW = 31, GH = 45;
let sessionPromise = null;
// Cho màn hình chờ biết: mô hình đã nạp trong lần mở trang này chưa, và lần đầu phải tải khoảng bao nhiêu (mô hình làm phẳng + bộ chạy).
let ready = false;
export const DOWNLOAD_MB = 32; // mo hinh lam phang ~31,8 MB (bo chay 10,6 MB da tai o buoc tim mep)
export function isReady() { return ready; }

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = await import('./vendor/ort/ort.wasm.min.mjs?v=1.18.0');
      ort.env.wasm.wasmPaths = new URL('./vendor/ort/', import.meta.url).href;
      ort.env.wasm.numThreads = 1; // nhiều luồng cần trang được "cách ly", không có trên máy chủ tĩnh
      const base = new URL('./vendor/uvdoc/', import.meta.url).href;
      // Mot file duy nhat (da gop phan trong so vao): ban chay duoc tren Safari iPhone khong doc duoc mo hinh tach hai file.
      const session = await ort.InferenceSession.create(base + 'UVDoc_grid_single.onnx', { executionProviders: ['wasm'] });
      ready = true;
      return { ort, session };
    })();
    sessionPromise.catch(() => { sessionPromise = null; });
  }
  return sessionPromise;
}

// Trả về lưới Float32Array [2, 45, 31], giá trị trong [-1, 1]: kênh 0 = x, kênh 1 = y.
export async function predictGrid(canvas) {
  const { ort, session } = await getSession();
  const small = document.createElement('canvas');
  small.width = IN_W; small.height = IN_H;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(canvas, 0, 0, IN_W, IN_H);
  const px = sctx.getImageData(0, 0, IN_W, IN_H).data;
  const n = IN_W * IN_H;
  const input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    input[i] = px[i * 4] / 255;
    input[n + i] = px[i * 4 + 1] / 255;
    input[2 * n + i] = px[i * 4 + 2] / 255;
  }
  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, IN_H, IN_W]) };
  const out = await session.run(feeds);
  return out[session.outputNames[0]].data;
}

// Nắn ảnh theo lưới. Trả về canvas mới cùng kích thước.
export function applyGrid(canvas, grid) {
  const w = canvas.width, h = canvas.height;
  const src = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  const s = src.data;
  const outImg = new ImageData(w, h);
  const o = outImg.data;
  const G = GW * GH;
  // Vị trí trên lưới theo cột giống nhau ở mọi hàng: tính một lần (cùng công thức, nên kết quả không đổi).
  const X0 = new Int32Array(w), TX = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    const gx = (x / (w - 1)) * (GW - 1);
    let x0 = gx | 0; if (x0 > GW - 2) x0 = GW - 2;
    X0[x] = x0; TX[x] = gx - x0;
  }
  const w4 = w * 4;
  for (let y = 0; y < h; y++) {
    const gy = (y / (h - 1)) * (GH - 1);
    let y0 = gy | 0; if (y0 > GH - 2) y0 = GH - 2;
    const ty = gy - y0, row = y0 * GW;
    let q = y * w4;
    for (let x = 0; x < w; x++, q += 4) {
      const tx = TX[x];
      const i00 = row + X0[x], i01 = i00 + 1, i10 = i00 + GW, i11 = i10 + 1;
      const mx = (grid[i00] * (1 - tx) + grid[i01] * tx) * (1 - ty) + (grid[i10] * (1 - tx) + grid[i11] * tx) * ty;
      const my = (grid[G + i00] * (1 - tx) + grid[G + i01] * tx) * (1 - ty) + (grid[G + i10] * (1 - tx) + grid[G + i11] * tx) * ty;
      let sx = ((mx + 1) / 2) * (w - 1), sy = ((my + 1) / 2) * (h - 1);
      sx = sx < 0 ? 0 : sx > w - 1 ? w - 1 : sx;
      sy = sy < 0 ? 0 : sy > h - 1 ? h - 1 : sy;
      let xa = sx | 0, ya = sy | 0;
      if (xa > w - 2) xa = Math.max(0, w - 2);
      if (ya > h - 2) ya = Math.max(0, h - 2);
      const fx = sx - xa, fy = sy - ya;
      const p00 = (ya * w + xa) * 4, p01 = p00 + 4, p10 = p00 + w4, p11 = p10 + 4;
      o[q] = (s[p00] * (1 - fx) + s[p01] * fx) * (1 - fy) + (s[p10] * (1 - fx) + s[p11] * fx) * fy;
      o[q + 1] = (s[p00 + 1] * (1 - fx) + s[p01 + 1] * fx) * (1 - fy) + (s[p10 + 1] * (1 - fx) + s[p11 + 1] * fx) * fy;
      o[q + 2] = (s[p00 + 2] * (1 - fx) + s[p01 + 2] * fx) * (1 - fy) + (s[p10 + 2] * (1 - fx) + s[p11 + 2] * fx) * fy;
      o[q + 3] = 255;
    }
  }
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  out.getContext('2d').putImageData(outImg, 0, 0);
  return out;
}

// Giữ mép trang theo khung cắt (U27). Mô hình tự đoán lại mép giấy và có lúc đặt một cạnh lọt vào TRONG
// khung 4 góc (nhất là khi giấy nằm sát mép ảnh chụp) → mất chữ gần mép. Khung 4 góc là chuẩn: cạnh nào
// của lưới nằm trong khung (hoặc sát hơn `pad`) thì đẩy ra ngoài khung đúng `pad`; cạnh nào thừa ra ngoài
// quá `maxOut` (lấy thêm nhiều mặt bàn) thì kéo vào còn `maxOut`. Độ dời giảm dần tới 0 ở cạnh đối diện,
// nên trang chỉ giãn nhẹ, không méo cục bộ. quad: 4 góc (điểm ảnh, theo toạ độ của canvas đưa vào mô hình).
// pad, maxOut: phần của chiều cao (cạnh trên / dưới) hoặc chiều rộng (cạnh trái / phải) của trang. Sửa lưới tại chỗ.
export function fitGridToQuad(grid, w, h, quad, pad = 0.005, maxOut = 0.02) {
  const G = GW * GH, sx = (w - 1) / 2, sy = (h - 1) / 2;
  const P = (i, j) => { const k = j * GW + i; return { x: (grid[k] + 1) * sx, y: (grid[G + k] + 1) * sy }; };
  const { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl } = quad;
  const mid = { x: (tl.x + tr.x + br.x + bl.x) / 4, y: (tl.y + tr.y + br.y + bl.y) / 4 };
  const ph = (Math.hypot(bl.x - tl.x, bl.y - tl.y) + Math.hypot(br.x - tr.x, br.y - tr.y)) / 2;
  const pw = (Math.hypot(tr.x - tl.x, tr.y - tl.y) + Math.hypot(br.x - bl.x, br.y - bl.y)) / 2;
  // Mỗi cạnh: đường thẳng a→b, pháp tuyến hướng RA NGOÀI, và cách lấy các điểm biên của lưới.
  const sides = [
    { a: tl, b: tr, size: ph, n: GW, pt: (k) => [k, 0], wgt: (i, j) => 1 - j / (GH - 1) },
    { a: bl, b: br, size: ph, n: GW, pt: (k) => [k, GH - 1], wgt: (i, j) => j / (GH - 1) },
    { a: tl, b: bl, size: pw, n: GH, pt: (k) => [0, k], wgt: (i, j) => 1 - i / (GW - 1) },
    { a: tr, b: br, size: pw, n: GH, pt: (k) => [GW - 1, k], wgt: (i, j) => i / (GW - 1) },
  ];
  const dx = new Float64Array(G), dy = new Float64Array(G);
  let moved = 0;
  for (const s of sides) {
    let nx = s.b.y - s.a.y, ny = s.a.x - s.b.x;
    const L = Math.hypot(nx, ny) || 1; nx /= L; ny /= L;
    if ((mid.x - s.a.x) * nx + (mid.y - s.a.y) * ny > 0) { nx = -nx; ny = -ny; } // (nx, ny) chỉ ra ngoài khung
    const lo = pad * s.size, hi = maxOut * s.size;
    // Độ dời ra ngoài cần cho từng điểm biên (âm = kéo vào).
    const need = new Float64Array(s.n);
    for (let k = 0; k < s.n; k++) {
      const [i, j] = s.pt(k), q = P(i, j);
      const out = (q.x - s.a.x) * nx + (q.y - s.a.y) * ny; // > 0: điểm biên nằm ngoài khung
      need[k] = out < lo ? lo - out : out > hi ? hi - out : 0;
      if (need[k]) moved = Math.max(moved, Math.abs(need[k]) / s.size);
    }
    for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
      const k = s.n === GW ? i : j, d = need[k] * s.wgt(i, j);
      if (d) { dx[j * GW + i] += d * nx; dy[j * GW + i] += d * ny; }
    }
  }
  for (let k = 0; k < G; k++) { grid[k] += dx[k] / sx; grid[G + k] += dy[k] / sy; }
  return moved; // độ dời lớn nhất (phần của cỡ trang) — để soát
}

export async function dewarp(canvas) {
  return applyGrid(canvas, await predictGrid(canvas));
}
