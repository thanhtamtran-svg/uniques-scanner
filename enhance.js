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

const smooth = (t) => t * t * (3 - 2 * t);

// data: RGBA (Uint8ClampedArray), sửa tại chỗ. mode: 'clear' | 'bw' | 'color'.
// strength 0..1: 0 = nhẹ (giữ mọi nét nhạt, còn bóng mờ), 1 = mạnh (nền trắng hẳn, chữ đậm).
// mask (tuỳ chọn): bản đồ chữ { w, h, data } từ textmask.js. Có mask thì: ngoài vùng chữ, các vết
// nhạt (bóng, chấm nếp gấp, bẩn) bị đẩy về trắng; trong vùng chữ, "làm đậm chữ mờ" áp dụng trọn.
export function enhanceData(data, w, h, mode, strength = 0.5, boost = 0, mask = null) {
  const n = w * h;
  const gray = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];

  // 1) Độ sáng giấy tại chỗ, ở nửa độ phân giải.
  const w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2), n2 = w2 * h2;
  const bg = new Float32Array(n2), sat = new Float32Array(n2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const x0 = 2 * x, y0 = 2 * y, x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
    const i00 = y0 * w + x0, i01 = y0 * w + x1, i10 = y1 * w + x0, i11 = y1 * w + x1, j = y * w2 + x;
    bg[j] = (gray[i00] + gray[i01] + gray[i10] + gray[i11]) / 4;
    const R = data[i00 * 4] + data[i01 * 4] + data[i10 * 4] + data[i11 * 4];
    const Gc = data[i00 * 4 + 1] + data[i01 * 4 + 1] + data[i10 * 4 + 1] + data[i11 * 4 + 1];
    const B = data[i00 * 4 + 2] + data[i01 * 4 + 2] + data[i10 * 4 + 2] + data[i11 * 4 + 2];
    const mx = Math.max(R, Gc, B), mn = Math.min(R, Gc, B);
    sat[j] = mx > 0 ? (mx - mn) / mx : 0; // 0 = xám / trắng, 1 = màu rực
  }
  const raw2 = bg.slice();
  const isPaper = new Float32Array(n2).fill(1); // 1 = giay (duoc phep khu bong / lam sach), 0 = mang in dam hoac co mau
  const r = Math.max(4, Math.round(Math.min(w2, h2) / 90));
  filter2D(bg, w2, h2, r, 'max'); filter2D(bg, w2, h2, r, 'min'); // bỏ chữ (tối, mảnh)
  filter2D(bg, w2, h2, r, 'min'); filter2D(bg, w2, h2, r, 'max'); // bỏ vệt chói (sáng, mảnh)

  // 1') Chỉ coi là "giấy bị bóng" những chỗ thật sự là giấy. Một mảng in đậm hoặc có màu (dải tiêu đề,
  //     logo, ảnh) KHÔNG phải bóng: nếu chia cho độ sáng của chính nó thì mảng đó bị tẩy thành trắng.
  //     Cách làm: dựng một "mặt giấy" trơn từ các ô chắc chắn là giấy (sáng, không màu), rồi ở chỗ nào
  //     tối hơn hẳn mặt giấy đó hoặc có màu thì dùng mặt giấy thay cho độ sáng tại chỗ.
  {
    const C = Math.max(4, r), gw = Math.ceil(w2 / C), gh = Math.ceil(h2 / C), G = gw * gh;
    const cB = new Float32Array(G), cS = new Float32Array(G), cN = new Float32Array(G);
    for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
      const j = y * w2 + x, g = ((y / C) | 0) * gw + ((x / C) | 0);
      if (bg[j] > cB[g]) cB[g] = bg[j];
    }
    for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
      const j = y * w2 + x, g = ((y / C) | 0) * gw + ((x / C) | 0);
      if (raw2[j] >= 0.85 * cB[g]) { cS[g] += sat[j]; cN[g]++; } // màu của phần sáng nhất trong ô (nền, không phải chữ)
    }
    const cand = [];
    for (let g = 0; g < G; g++) { cS[g] = cN[g] ? cS[g] / cN[g] : 1; if (cS[g] < 0.2) cand.push(cB[g]); }
    if (cand.length >= G * 0.05) {
      cand.sort((p, q) => p - q);
      const paperLevel = cand[Math.min(cand.length - 1, Math.floor(cand.length * 0.85))];
      let F = new Float32Array(G), have = new Uint8Array(G), filled = 0;
      for (let g = 0; g < G; g++) if (cS[g] < 0.2 && cB[g] >= 0.55 * paperLevel) { F[g] = cB[g]; have[g] = 1; filled++; }
      // Lấp các ô không phải giấy bằng trung bình các ô giấy kề bên, lan dần vào trong.
      for (let pass = 0; filled < G && pass < gw + gh; pass++) {
        const F2 = F.slice(), have2 = have.slice();
        for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
          const g = y * gw + x;
          if (have[g]) continue;
          let acc = 0, cnt = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const yy = y + dy, xx = x + dx;
            if (yy < 0 || yy >= gh || xx < 0 || xx >= gw) continue;
            const q = yy * gw + xx;
            if (have[q]) { acc += F[q]; cnt++; }
          }
          if (cnt) { F2[g] = acc / cnt; have2[g] = 1; filled++; }
        }
        F = F2; have = have2;
      }
      filter2D(F, gw, gh, 1, 'box');
      filter2D(sat, w2, h2, Math.max(2, r >> 1), 'box');
      for (let y = 0; y < h2; y++) {
        let fy = (y + 0.5) / C - 0.5; if (fy < 0) fy = 0;
        let ya = fy | 0; if (ya > gh - 1) ya = gh - 1;
        const yb = Math.min(ya + 1, gh - 1), ty = Math.min(1, fy - ya);
        for (let x = 0; x < w2; x++) {
          let fx = (x + 0.5) / C - 0.5; if (fx < 0) fx = 0;
          let xa = fx | 0; if (xa > gw - 1) xa = gw - 1;
          const xb = Math.min(xa + 1, gw - 1), tx = Math.min(1, fx - xa);
          const f = (F[ya * gw + xa] * (1 - tx) + F[ya * gw + xb] * tx) * (1 - ty) +
                    (F[yb * gw + xa] * (1 - tx) + F[yb * gw + xb] * tx) * ty;
          const j = y * w2 + x;
          let wb = (bg[j] / Math.max(1, f) - 0.45) / 0.2;   // tối hơn 45% mặt giấy → không phải bóng
          wb = wb < 0 ? 0 : wb > 1 ? 1 : wb;
          let ws = 1 - (sat[j] - 0.18) / 0.14;               // có màu rõ → không phải giấy
          ws = ws < 0 ? 0 : ws > 1 ? 1 : ws;
          const k = smooth(wb) * smooth(ws);
          bg[j] = k * bg[j] + (1 - k) * f;
          isPaper[j] = k;
        }
      }
    }
  }
  filter2D(bg, w2, h2, Math.max(2, r >> 1), 'box');

  const v = new Float32Array(n); // 1 = giấy trắng
  const paper = mode === 'color' ? new Float32Array(n) : null; // độ sáng giấy tại từng điểm (cho bộ lọc màu)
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
      if (paper) paper[y * w + x] = b;
    }
  }
  const before = paper ? v.slice() : null; // để biết bước làm sạch đã đẩy điểm nào về trắng, bao nhiêu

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
        // Khong lam sach tren mang in dam / co mau (dai tieu de, logo, anh), ke ca khi no cham mep giay.
        const pw = isPaper[Math.min(h2 - 1, y >> 1) * w2 + Math.min(w2 - 1, x >> 1)];
        let cleaned;
        if (nearEdgeY || x < edgeX || x >= w - edgeX) {
          cleaned = v[i] + (1 - v[i]) * pw; // sát mép giấy mà không phải chữ: nền lọt vào khi cắt → trắng
        } else {
          // Vết nhạt (sáng hơn 55% màu giấy) → trắng hẳn; điểm đậm (dưới 35%) giữ nguyên.
          let c = (v[i] - 0.35) / 0.2;
          c = c < 0 ? 0 : c > 1 ? 1 : c;
          // Trong mảng đậm dày (mật độ > 25%) thì không làm sạch, để giữ trọn logo / con dấu.
          let keep = (dense[i] - 0.12) / 0.13;
          keep = keep < 0 ? 0 : keep > 1 ? 1 : keep;
          cleaned = v[i] + (1 - v[i]) * c * (1 - keep) * pw;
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
  const cBlack = 0.03 + 0.12 * strength, cWhite = 0.99 - 0.14 * strength; // riêng cho bộ lọc màu
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let t = (v[i] + amount * (v[i] - m[i]) - black) / (white - black);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    t = Math.pow(t, gamma);
    if (mode === 'bw') {
      data[p] = data[p + 1] = data[p + 2] = t < 0.5 ? 0 : 255;
    } else if (mode === 'color') {
      // Bộ lọc màu: chia từng kênh màu cho độ sáng giấy tại chỗ (hết bóng, giấy về trắng) rồi kéo
      // tương phản nhẹ. Không ép về đen như bộ lọc chữ, để mảng màu in trên giấy giữ đúng màu.
      const b0 = before[i];
      const lift = b0 < 1 && v[i] > b0 ? (v[i] - b0) / (1 - b0) : 0; // phần đã được làm sạch về trắng
      for (let c = 0; c < 3; c++) {
        let q = data[p + c] / paper[i];
        if (lift > 0) q += (1 - q) * Math.min(1, lift);
        q = (q - cBlack) / (cWhite - cBlack);
        data[p + c] = q <= 0 ? 0 : q >= 1 ? 255 : 255 * q;
      }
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
