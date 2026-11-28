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

export async function dewarp(canvas) {
  return applyGrid(canvas, await predictGrid(canvas));
}
