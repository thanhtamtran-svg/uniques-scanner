// Tìm vùng có chữ bằng mô hình PP-OCRv5 mobile (DBNet, ~4,6 MB, PaddlePaddle phát hành).
// Trả về một "bản đồ chữ" thu nhỏ: 1 = chỗ có chữ, 0 = không phải chữ. Bộ lọc dùng nó để
// làm sạch chỗ không phải chữ và làm đậm chỗ có chữ.
// Nguồn: https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx

const LONG_SIDE = 960, THRESH = 0.3;
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
let sessionPromise = null;
// Cho màn hình chờ biết: mô hình đã nạp trong lần mở trang này chưa, và lần đầu phải tải khoảng bao nhiêu (mô hình tìm vùng chữ).
let ready = false;
export const DOWNLOAD_MB = 5;
export function isReady() { return ready; }

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = await import('./vendor/ort/ort.wasm.min.mjs?v=1.18.0');
      ort.env.wasm.wasmPaths = new URL('./vendor/ort/', import.meta.url).href;
      ort.env.wasm.numThreads = 1;
      const url = new URL('./vendor/ppocr/PP-OCRv5_mobile_det.onnx', import.meta.url).href;
      const session = await ort.InferenceSession.create(url, { executionProviders: ['wasm'] });
      ready = true;
      return { ort, session };
    })();
    sessionPromise.catch(() => { sessionPromise = null; });
  }
  return sessionPromise;
}

// Trả về { w, h, data: Float32Array } — bản đồ chữ đã nới rộng và làm mềm mép.
export async function detectTextMask(canvas) {
  const { ort, session } = await getSession();
  const s = LONG_SIDE / Math.max(canvas.width, canvas.height);
  const w = Math.max(32, Math.round((canvas.width * s) / 32) * 32);
  const h = Math.max(32, Math.round((canvas.height * s) / 32) * 32);
  const small = document.createElement('canvas');
  small.width = w; small.height = h;
  const ctx = small.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;
  const input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) { // mô hình nhận thứ tự kênh B, G, R
    input[i] = (px[i * 4 + 2] / 255 - MEAN[0]) / STD[0];
    input[n + i] = (px[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    input[2 * n + i] = (px[i * 4] / 255 - MEAN[2]) / STD[2];
  }
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, h, w]) });
  const prob = out[session.outputNames[0]].data;
  small.width = 0; small.height = 0;

  // Mô hình chỉ đánh dấu "lõi" của dòng chữ (co lại so với chữ thật) → nới ra theo độ dày lõi.
  const mask = new Float32Array(n);
  for (let x = 0; x < w; x++) {
    let y = 0;
    while (y < h) {
      if (prob[y * w + x] < THRESH) { y++; continue; }
      let y1 = y;
      while (y1 + 1 < h && prob[(y1 + 1) * w + x] >= THRESH) y1++;
      const e = Math.round(0.8 * (y1 - y + 1)) + 3;
      for (let yy = Math.max(0, y - e); yy <= Math.min(h - 1, y1 + e); yy++) mask[yy * w + x] = 1;
      y = y1 + 1;
    }
  }
  // Nới ngang 8 điểm rồi làm mềm mép 3 điểm.
  const tmp = new Float32Array(n);
  const R = 8;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let last = -1e9;
    for (let x = 0; x < w; x++) { if (mask[o + x]) last = x; tmp[o + x] = x - last <= R ? 1 : 0; }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (mask[o + x]) last = x; if (last - x <= R) tmp[o + x] = 1; }
  }
  const B = 3, soft = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let acc = 0, cnt = 0;
    for (let dy = -B; dy <= B; dy += B) for (let dx = -B; dx <= B; dx += B) {
      const yy = y + dy, xx = x + dx;
      if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue;
      acc += tmp[yy * w + xx]; cnt++;
    }
    soft[y * w + x] = acc / cnt;
  }
  return { w, h, data: soft };
}
