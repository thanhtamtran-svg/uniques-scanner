// Gợi ý tên file theo LOẠI giấy tờ (U23). Đọc chữ ngay trên máy bằng Tesseract.js đặt sẵn trong vendor/tesseract;
// không gửi ảnh hay chữ đi đâu. Chỉ lấy LOẠI giấy tờ từ vài từ khoá to, rõ. Cố ý KHÔNG lấy ngày, tên tổ chức
// hay bất cứ chữ nào khác từ giấy: lần thử ngày 2026-11-28 cho thấy máy đọc ngày có lúc sai và hay nhặt nhầm
// tên người (xem DE-XUAT-LUU-VA-XUAT-FILE.md mục 9).
// Bộ đọc chữ chỉ được tải khi cần (lần đầu khoảng 7 MB), chạy trong một luồng riêng và được tắt ngay sau khi đọc xong.

const BASE = new URL('./vendor/tesseract', import.meta.url).href;
const LIB = '7.0.0';
const MAX_SIDE = 1600; // đủ để đọc các từ khoá to; ảnh nhỏ hơn thì nhanh và ít tốn bộ nhớ hơn

async function toCanvas(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('The page image could not be read.'));
      im.src = url;
    });
    const s = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * s));
    c.height = Math.max(1, Math.round(img.naturalHeight * s));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally { URL.revokeObjectURL(url); }
}

export async function readText(blob) {
  const canvas = await toCanvas(blob);
  const { default: Tesseract } = await import(`./vendor/tesseract/tesseract.esm.min.js?lib=${LIB}`);
  const worker = await Tesseract.createWorker('eng', 1, {
    workerPath: `${BASE}/worker.min.js?lib=${LIB}`,
    corePath: BASE,
    langPath: BASE,
    gzip: true,
    workerBlobURL: false, // nạp thẳng file cùng trang, không qua blob
    cacheMethod: 'none',  // không tự tạo thêm kho dữ liệu trong trình duyệt; để bộ nhớ đệm của trình duyệt lo
  });
  try {
    const { data } = await worker.recognize(canvas);
    return data.text || '';
  } finally {
    await worker.terminate();
    canvas.width = canvas.height = 0;
  }
}

// Bỏ dấu tiếng Việt và viết hoa, vì bộ đọc chữ tiếng Anh đọc "HÓA ĐƠN" thành "HOA DON".
function fold(text) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'D').toUpperCase();
}

// Trả về loại giấy tờ (dùng làm đầu tên file) hoặc null khi không đủ chắc.
export function classify(text) {
  const u = fold(text || '');
  const lines = u.split('\n').map((l) => l.trim()).filter(Boolean);
  const has = (...words) => words.some((w) => u.includes(w));
  const count = (...words) => words.filter((w) => u.includes(w)).length;

  if (has('BOARDING PASS', 'THE LEN MAY BAY') || (has('FLIGHT') && has('GATE', 'SEAT', 'BOARDING TIME'))) return 'Boarding_Pass';
  if (/^(TAX |VAT )?INVOICE\b/m.test(u) || has('HOA DON')) return 'Invoice';
  if (has('RECEIPT', 'BIEN LAI', 'PHIEU THU', 'PHIEU THANH TOAN')
    || count('AMOUNT', 'TOTAL', 'SUBTOTAL', 'VISA', 'MASTERCARD', 'CASH', 'SALE', 'CONTACTLESS', 'CHANGE', 'TONG CONG', 'TIEN MAT', 'THANH TOAN') >= 2) return 'Receipt';
  // Hợp đồng / biên bản: chỉ nhận khi từ khoá đứng đầu một dòng NGẮN ở đầu trang (tức là tiêu đề),
  // không nhận khi nó chỉ được nhắc tới trong một câu văn.
  const title = (re) => lines.slice(0, 8).some((l) => l.length <= 60 && re.test(l));
  if (title(/^(HOP DONG\b|CONTRACT\b|[A-Z ]{0,24}AGREEMENT\b)/)) return 'Contract';
  if (title(/^(BIEN BAN\b|MEETING MINUTES\b|MINUTES OF\b)/)) return 'Minutes';
  return null;
}

export async function suggestDocType(blob) {
  return classify(await readText(blob));
}
