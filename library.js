// Kho bản quét đã lưu ("My scans"): chỉ giữ FILE THÀNH PHẨM (PDF / JPG), không giữ ảnh chụp gốc.
// Lưu trong IndexedDB của trình duyệt, tức là nằm trên chính máy của người dùng; không gửi đi đâu.
// Mỗi mục: { id, scanId, name, format, createdAt, updatedAt, pages, size, files: [{ name, type, blob }], thumb }.
// scanId = mã của lượt quét. Cùng lượt quét + cùng định dạng thì CẬP NHẬT mục cũ, không thêm mục mới.
// Tên file không phải là danh tính: hai lượt quét trùng tên vẫn là hai mục riêng.

const DB_NAME = 'uniques-scanner', STORE = 'scans';
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('This browser cannot store scans on the device.')); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Could not open the scan library.'));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}
async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('The scan library could not be updated.'));
  });
}

// Xin trình duyệt đừng tự xoá dữ liệu khi máy thiếu chỗ (trình duyệt có thể từ chối).
export async function requestPersistence() {
  try { return !!(navigator.storage && navigator.storage.persist && await navigator.storage.persist()); } catch (_) { return false; }
}

export async function saveScan({ scanId, name, format, pages, files, thumb }) {
  const size = files.reduce((t, f) => t + f.blob.size, 0);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const st = tx.objectStore(STORE);
    const all = st.getAll();
    all.onsuccess = () => {
      const old = scanId ? all.result.find((r) => r.scanId === scanId && r.format === format) : null;
      const now = Date.now();
      const rec = { scanId, name, format, pages, files, thumb, size, createdAt: old ? old.createdAt : now, updatedAt: now };
      if (old) rec.id = old.id;
      st.put(rec);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('The scan library could not be updated.'));
  });
}
export async function listScans() {
  const all = await run('readonly', (st) => st.getAll());
  return all.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)); // mới lưu nhất trước
}
export async function countScans() { return run('readonly', (st) => st.count()); }
export async function deleteScan(id) { return run('readwrite', (st) => st.delete(id)); }
