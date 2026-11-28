// Làm rõ chữ theo hướng Dropbox công bố (2016): KHÔNG quyết định từng điểm là "mực" hay
// "giấy" (việc đó gây răng cưa, mất chữ nhạt, biến nếp gấp thành vệt đen). Thay vào đó:
//   1) Ước lượng độ sáng của giấy tại từng chỗ (thay đổi chậm, tính ở ảnh thu nhỏ) và chia
//      ảnh cho nó → bóng lớn và phần lớn bóng nếp gấp biến mất, nền về gần trắng.
//   2) Tăng nhẹ độ chênh sáng-tối tại chỗ (giữ mép chữ).
//   3) Kéo tương phản bằng một đường cong liên tục; người dùng chỉnh "độ đậm".
// Nguồn: https://dropbox.tech/machine-learning/fast-document-rectification-and-enhancement

// Lọc max/min 1 chiều, thời gian không phụ thuộc cỡ cửa sổ (thuật toán van Herk / Gil–Werman).
function filter1D(src, n, r, isMax, P, G, Hh, out) {
  const k = 2 * r + 1, m = n + 2 * r;
  for (let i = 0; i < m; i++) { let j = i - r; P[i] = src[j < 0 ? 0 : j >= n ? n - 1 : j]; }
  for (let i = 0; i < m; i++) {
    G[i] = i % k === 0 ? P[i] : (isMax ? Math.max(G[i - 1], P[i]) : Math.min(G[i - 1], P[i]));
  }
  for (let i = m - 1; i >= 0; i--) {
    Hh[i] = (i === m - 1 || (i + 1) % k === 0) ? P[i] : (isMax ? Math.max(Hh[i + 1], P[i]) : Math.min(Hh[i + 1], P[i]));
  }
  for (let x = 0; x < n; x++) {
    out[x] = isMax ? Math.max(Hh[x], G[x + 2 * r]) : Math.min(Hh[x], G[x + 2 * r]);
  }
}

// Lọc 2 chiều tách thành hàng rồi cột. op: 'max' | 'min' | 'box'
function filter2D(img, w, h, r, op) {
  const L = Math.max(w, h) + 2 * r + 2;
  const P = new Float32Array(L), G = new Float32Array(L), Hh = new Float32Array(L);
  const line = new Float32Array(Math.max(w, h)), out = new Float32Array(Math.max(w, h));
  const run = (n) => {
    if (op === 'box') { // trung bình trượt
      let acc = 0; const k = 2 * r + 1;
      for (let i = -r; i <= r; i++) acc += line[i < 0 ? 0 : i >= n ? n - 1 : i];
      for (let x = 0; x < n; x++) {
        out[x] = acc / k;
        const add = x + r + 1, rem = x - r;
        acc += line[add >= n ? n - 1 : add] - line[rem < 0 ? 0 : rem];
      }
    } else filter1D(line, n, r, op === 'max', P, G, Hh, out);
  };
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) line[x] = img[o + x];
    run(w);
    for (let x = 0; x < w; x++) img[o + x] = out[x];
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) line[y] = img[y * w + x];
    run(h);
    for (let y = 0; y < h; y++) img[y * w + x] = out[y];
  }
}

// data: RGBA (Uint8ClampedArray), sửa tại chỗ. mode: 'clear' | 'bw' | 'color'.
// strength 0..1: 0 = nhẹ (giữ mọi nét nhạt, còn bóng mờ), 1 = mạnh (nền trắng hẳn, chữ đậm).
// mask (tuỳ chọn): bản đồ chữ { w, h, data } từ textmask.js. Có mask thì: ngoài vùng chữ, các vết
// nhạt (bóng, chấm nếp gấp, bẩn) bị đẩy về trắng; trong vùng chữ, "làm đậm chữ mờ" áp dụng trọn.
export function enhanceData(data, w, h, mode, strength = 0.5, boost = 0, mask = null) {
  const n = w * h;
  const gray = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];

  // 1) Độ sáng giấy tại chỗ, ở nửa độ phân giải.
  const w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2);
  const bg = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const x0 = 2 * x, y0 = 2 * y, x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
    bg[y * w2 + x] = (gray[y0 * w + x0] + gray[y0 * w + x1] + gray[y1 * w + x0] + gray[y1 * w + x1]) / 4;
  }
  const r = Math.max(4, Math.round(Math.min(w2, h2) / 90));
  filter2D(bg, w2, h2, r, 'max'); filter2D(bg, w2, h2, r, 'min'); // bỏ chữ (tối, mảnh)
  filter2D(bg, w2, h2, r, 'min'); filter2D(bg, w2, h2, r, 'max'); // bỏ vệt chói (sáng, mảnh)
  filter2D(bg, w2, h2, Math.max(2, r >> 1), 'box');

  const v = new Float32Array(n); // 1 = giấy trắng
  for (let y = 0; y < h; y++) {
    let fy = (y + 0.5) / 2 - 0.5; if (fy < 0) fy = 0;
    let ya = fy | 0; if (ya > h2 - 1) ya = h2 - 1;
    const yb = Math.min(ya + 1, h2 - 1), ty = Math.min(1, fy - ya);
    for (let x = 0; x < w; x++) {
      let fx = (x + 0.5) / 2 - 0.5; if (fx < 0) fx = 0;
      let xa = fx | 0; if (xa > w2 - 1) xa = w2 - 1;
      const xb = Math.min(xa + 1, w2 - 1), tx = Math.min(1, fx - xa);
      const b = Math.max(8,
        (bg[ya * w2 + xa] * (1 - tx) + bg[ya * w2 + xb] * tx) * (1 - ty) +
        (bg[yb * w2 + xa] * (1 - tx) + bg[yb * w2 + xb] * tx) * ty);
      v[y * w + x] = Math.min(1.1, gray[y * w + x] / b);
    }
  }

  // 1a) Có bản đồ chữ: lấy trọng số "là chữ" cho từng điểm và làm sạch chỗ không phải chữ.
  let tw = null;
  if (mask) {
    // Mảng đậm và dày (logo, con dấu, hình) được bảo vệ: đo mật độ điểm đậm quanh mỗi điểm.
    const dense = new Float32Array(n);
    for (let i = 0; i < n; i++) dense[i] = v[i] < 0.4 ? 1 : 0;
    filter2D(dense, w, h, Math.max(4, Math.round(Math.min(w, h) / 45)), 'box');
    const edgeX = Math.round(w * 0.02), edgeY = Math.round(h * 0.012);
    tw = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      const my = Math.min(mask.h - 1, ((y + 0.5) * mask.h / h) | 0) * mask.w;
      const nearEdgeY = y < edgeY || y >= h - edgeY;
      for (let x = 0; x < w; x++) {
        const t = mask.data[my + Math.min(mask.w - 1, ((x + 0.5) * mask.w / w) | 0)];
        const i = y * w + x;
        tw[i] = t;
        if (t >= 1) continue;
        let cleaned;
        if (nearEdgeY || x < edgeX || x >= w - edgeX) {
          cleaned = 1; // sát mép giấy mà không phải chữ: nền lọt vào khi cắt → trắng hẳn
        } else {
          // Vết nhạt (sáng hơn 55% màu giấy) → trắng hẳn; điểm đậm (dưới 35%) giữ nguyên.
          let c = (v[i] - 0.35) / 0.2;
          c = c < 0 ? 0 : c > 1 ? 1 : c;
          // Trong mảng đậm dày (mật độ > 25%) thì không làm sạch, để giữ trọn logo / con dấu.
          let keep = (dense[i] - 0.12) / 0.13;
          keep = keep < 0 ? 0 : keep > 1 ? 1 : keep;
          cleaned = v[i] + (1 - v[i]) * c * (1 - keep);
        }
        v[i] = t * v[i] + (1 - t) * cleaned;
      }
    }
  }

  // 1b) Làm đậm chữ mờ (boost 0..1): ở mỗi vùng, đo xem nét đậm nhất quanh đó đậm tới đâu;
  //     vùng nào chữ in nhạt thì nhân độ đậm lên cho gần bằng chữ in rõ. Vùng không có chữ
  //     (chỉ có giấy, bóng rất nhạt) thì không nhân, để không làm nổi bóng nếp gấp.
  if (boost > 0) {
    const R = Math.max(4, Math.round(Math.min(w, h) / 40));
    const ink = v.slice();
    filter2D(ink, w, h, 1, 'box');   // bỏ nhiễu điểm
    filter2D(ink, w, h, R, 'min');   // nét đậm nhất quanh mỗi điểm
    filter2D(ink, w, h, R, 'box');
    // Chỉ nhân phần "nét mảnh" (tối hơn trung bình quanh nó), không nhân các mảng bóng rộng.
    const fine = v.slice();
    filter2D(fine, w, h, Math.max(3, Math.round(Math.min(w, h) / 110)), 'box');
    const TARGET = 0.75, maxGain = 1 + 5 * boost;
    for (let i = 0; i < n; i++) {
      const depth = 1 - ink[i];                       // 0 = không có mực, 1 = đen hẳn
      let wgt = (depth - 0.10) / 0.12;                // dưới 10% coi như không có chữ
      wgt = wgt < 0 ? 0 : wgt > 1 ? 1 : wgt;
      if (tw) wgt = tw[i];                            // đã biết chỗ nào là chữ thì tin bản đồ chữ
      let g = TARGET / Math.max(depth, 0.05);
      g = g < 1 ? 1 : g > maxGain ? maxGain : g;
      const stroke = fine[i] - v[i];                  // > 0 ở nét chữ mảnh
      if (stroke > 0) v[i] -= (g - 1) * wgt * stroke;
    }
  }

  // 2) Tăng độ chênh tại chỗ: nét chữ (mép sắc) được đẩy đậm hơn bóng (loang dần).
  const m = v.slice();
  filter2D(m, w, h, Math.max(3, Math.round(Math.min(w, h) / 150)), 'box');
  const amount = 0.4 + 0.6 * strength;

  // 3) Đường cong tương phản liên tục.
  const white = 0.97 - 0.20 * strength; // sáng hơn mức này → trắng hẳn
  const black = 0.15 + 0.35 * strength; // tối hơn mức này → đen hẳn
  const gamma = 1 + 0.6 * strength;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let t = (v[i] + amount * (v[i] - m[i]) - black) / (white - black);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    t = Math.pow(t, gamma);
    if (mode === 'bw') {
      data[p] = data[p + 1] = data[p + 2] = t < 0.5 ? 0 : 255;
    } else if (mode === 'color') {
      // Giữ màu gốc, chỉ đổi độ sáng; chỗ đã về trắng thì trắng hẳn.
      const k = (255 * t) / Math.max(1, gray[i]);
      data[p] = t >= 1 ? 255 : Math.min(255, data[p] * k);
      data[p + 1] = t >= 1 ? 255 : Math.min(255, data[p + 1] * k);
      data[p + 2] = t >= 1 ? 255 : Math.min(255, data[p + 2] * k);
    } else {
      data[p] = data[p + 1] = data[p + 2] = 255 * t;
    }
  }
}

// Bản dùng trong trình duyệt: nhận canvas, trả canvas mới.
export function enhance(src, mode, strength, boost, mask) {
  if (mode === 'original') return src;
  const w = src.width, h = src.height;
  const id = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  enhanceData(id.data, w, h, mode, strength, boost, mask);
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  out.getContext('2d').putImageData(id, 0, 0);
  return out;
}
