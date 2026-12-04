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

// Trung bình trượt theo chiều DỌC, đi theo từng hàng thay vì từng cột: đọc bộ nhớ liền mạch nên nhanh hơn
// nhiều trên ảnh lớn. Phép tính cho mỗi cột giữ đúng thứ tự như cách đi theo cột, nên kết quả giống hệt.
// Vì ghi đè tại chỗ, phải giữ bản gốc của r+1 hàng gần nhất (cần khi trừ hàng vừa ra khỏi cửa sổ).
function boxCols(img, w, h, r) {
  const k = 2 * r + 1, R1 = r + 1;
  const acc = new Float64Array(w), ring = new Float32Array(R1 * w);
  for (let i = -r; i <= r; i++) {
    const o = (i < 0 ? 0 : i >= h ? h - 1 : i) * w;
    for (let x = 0; x < w; x++) acc[x] += img[o + x];
  }
  for (let y = 0; y < h; y++) {
    const o = y * w, keep = (y % R1) * w;
    const add = (y + r + 1 >= h ? h - 1 : y + r + 1) * w;       // hàng sắp vào cửa sổ (chưa bị ghi đè, trừ ở hàng cuối — khi đó không còn dùng nữa)
    const rem = ((y - r < 0 ? 0 : y - r) % R1) * w;               // hàng sắp ra khỏi cửa sổ: lấy từ bản gốc đã giữ
    for (let x = 0; x < w; x++) {
      ring[keep + x] = img[o + x];
      img[o + x] = acc[x] / k;
    }
    if (y < h - 1) for (let x = 0; x < w; x++) acc[x] += img[add + x] - ring[rem + x];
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
  if (op === 'box') { boxCols(img, w, h, r); return; }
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

  // v: 1 = giấy trắng. Dùng lại chính vùng nhớ của ảnh xám (sau bước này không cần ảnh xám nữa) để đỡ
  // một mảng lớn bằng cả ảnh — quan trọng với bộ nhớ của iPhone.
  const v = gray;
  const paper = mode === 'color' ? new Float32Array(n) : null; // độ sáng giấy tại từng điểm (cho bộ lọc màu)
  // Hệ số nội suy theo cột giống nhau ở mọi hàng: tính một lần.
  const XA = new Int32Array(w), XB = new Int32Array(w), TX = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    let fx = (x + 0.5) / 2 - 0.5; if (fx < 0) fx = 0;
    let xa = fx | 0; if (xa > w2 - 1) xa = w2 - 1;
    XA[x] = xa; XB[x] = Math.min(xa + 1, w2 - 1); TX[x] = Math.min(1, fx - xa);
  }
  for (let y = 0; y < h; y++) {
    let fy = (y + 0.5) / 2 - 0.5; if (fy < 0) fy = 0;
    let ya = fy | 0; if (ya > h2 - 1) ya = h2 - 1;
    const yb = Math.min(ya + 1, h2 - 1), ty = Math.min(1, fy - ya);
    const ra = ya * w2, rb = yb * w2, o = y * w;
    for (let x = 0; x < w; x++) {
      const xa = XA[x], xb = XB[x], tx = TX[x];
      const b = Math.max(8,
        (bg[ra + xa] * (1 - tx) + bg[ra + xb] * tx) * (1 - ty) +
        (bg[rb + xa] * (1 - tx) + bg[rb + xb] * tx) * ty);
      v[o + x] = Math.min(1.1, gray[o + x] / b);
      if (paper) paper[o + x] = b;
    }
  }
  const before = paper ? v.slice() : null; // để biết bước làm sạch đã đẩy điểm nào về trắng, bao nhiêu

  // 1a) Có bản đồ chữ: lấy trọng số "là chữ" cho từng điểm và làm sạch chỗ không phải chữ.
  // Vị trí cột tương ứng trong bản đồ chữ (bản đồ nhỏ hơn ảnh): tính một lần, dùng ở cả hai bước dưới.
  let MX = null;
  if (mask) {
    MX = new Int32Array(w);
    for (let x = 0; x < w; x++) MX[x] = Math.min(mask.w - 1, ((x + 0.5) * mask.w / w) | 0);
    // Mảng đậm và dày (logo, con dấu, hình) được bảo vệ: đo mật độ điểm đậm quanh mỗi điểm.
    const dense = new Float32Array(n);
    for (let i = 0; i < n; i++) dense[i] = v[i] < 0.4 ? 1 : 0;
    filter2D(dense, w, h, Math.max(4, Math.round(Math.min(w, h) / 45)), 'box');
    const edgeX = Math.round(w * 0.02), edgeY = Math.round(h * 0.012);
    // Bộ lọc màu: nét có màu rõ (con dấu đỏ, chữ ký mực xanh) KHÔNG phải vết bẩn, không làm sạch (U28).
    // Đo độ chênh giữa các kênh màu sau khi khử ám màu của giấy (màu trung bình của các điểm giấy sáng nhất).
    let KR = 0, KG = 0, KB = 0;
    if (mode === 'color') {
      let sr = 0, sg = 0, sb = 0, sn = 0;
      for (let i = 0, p = 0; i < n; i++, p += 4) if (v[i] > 0.97) { sr += data[p]; sg += data[p + 1]; sb += data[p + 2]; sn++; }
      if (sn) { const top = Math.max(sr, sg, sb) / sn; KR = top / Math.max(1, sr / sn); KG = top / Math.max(1, sg / sn); KB = top / Math.max(1, sb / sn); }
    }
    for (let y = 0; y < h; y++) {
      const my = Math.min(mask.h - 1, ((y + 0.5) * mask.h / h) | 0) * mask.w;
      const nearEdgeY = y < edgeY || y >= h - edgeY;
      for (let x = 0; x < w; x++) {
        const t = mask.data[my + MX[x]];
        const i = y * w + x;
        if (t >= 1) continue;
        // Khong lam sach tren mang in dam / co mau (dai tieu de, logo, anh), ke ca khi no cham mep giay.
        let pw = isPaper[Math.min(h2 - 1, y >> 1) * w2 + Math.min(w2 - 1, x >> 1)];
        if (KR) { // nét có màu rõ: độ chênh 25 → bắt đầu giữ, từ 45 → giữ trọn
          const p = i * 4, r = data[p] * KR, g = data[p + 1] * KG, b = data[p + 2] * KB;
          let cp = (Math.max(r, g, b) - Math.min(r, g, b) - 25) / 20;
          if (cp > 0) pw *= cp >= 1 ? 0 : 1 - cp;
        }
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
    for (let y = 0, i = 0; y < h; y++) {
      const my = mask ? Math.min(mask.h - 1, ((y + 0.5) * mask.h / h) | 0) * mask.w : 0;
      for (let x = 0; x < w; x++, i++) {
        const stroke = fine[i] - v[i];                  // > 0 ở nét chữ mảnh
        if (!(stroke > 0)) continue;
        const depth = 1 - ink[i];                       // 0 = không có mực, 1 = đen hẳn
        let wgt;
        if (mask) wgt = mask.data[my + MX[x]];          // đã biết chỗ nào là chữ thì tin bản đồ chữ
        else {
          wgt = (depth - 0.10) / 0.12;                  // dưới 10% coi như không có chữ
          wgt = wgt < 0 ? 0 : wgt > 1 ? 1 : wgt;
        }
        let g = TARGET / Math.max(depth, 0.05);
        g = g < 1 ? 1 : g > maxGain ? maxGain : g;
        v[i] -= (g - 1) * wgt * stroke;
      }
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
  if (mode === 'bw') {
    // Đen / trắng: t^gamma < 0,5 tương đương t < 0,5^(1/gamma), nên không cần tính luỹ thừa cho từng điểm.
    // Sát ngưỡng (hiếm) thì tính đúng như cũ để kết quả không lệch một điểm nào.
    const thr = Math.pow(0.5, 1 / gamma);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      let t = (v[i] + amount * (v[i] - m[i]) - black) / (white - black);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = t - thr;
      const dark = d > 1e-9 ? false : d < -1e-9 ? true : Math.pow(t, gamma) < 0.5;
      data[p] = data[p + 1] = data[p + 2] = dark ? 0 : 255;
    }
    return;
  }
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let t = (v[i] + amount * (v[i] - m[i]) - black) / (white - black);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    t = Math.pow(t, gamma);
    if (mode === 'color') {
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
