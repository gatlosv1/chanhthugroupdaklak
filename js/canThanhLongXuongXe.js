import { getCurrentUser, waitForAuth } from './auth.js';
import { db } from './firebase.js';
import { showToast } from './utils.js';
import { doc, getDoc, setDoc } from 'https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js';

const STORAGE_KEY = document.body.dataset.storageKey;
const COLLECTION_NAME = 'dragonFruitWeighingRecords';
const LOT_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,79}$/;
const elements = {
  save: document.getElementById('saveBtn'),
  create: document.getElementById('createPhieuBtn'),
  lotCode: document.getElementById('lotCode')
};

let submitting = false;

function readSavedWeighing() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) throw new Error('Chưa có phiếu cân đã lưu.');
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Dữ liệu phiếu cân không hợp lệ.');
  }
  return payload;
}

function todayValue() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function buildWeighingRecord(payload, lotCode) {
  const dateTime = String(payload.dateTime || '');
  const vehiclePlate = String(payload.plateNumber || '').trim().toUpperCase();
  const receivedDate = dateTime.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateTime)) {
    throw new Error('Ngày cân không hợp lệ. Kiểm tra ngày trên phiếu cân.');
  }
  if (receivedDate > todayValue()) {
    throw new Error('Ngày cân không được ở tương lai.');
  }
  if (!vehiclePlate) throw new Error('Nhập biển số xe trên phiếu cân trước khi lưu.');
  if (!Array.isArray(payload.rows) || payload.rows.length === 0) {
    throw new Error('Phiếu cân chưa có dữ liệu khối lượng.');
  }

  const rows = payload.rows.map((row) => {
    if (!row || !Array.isArray(row.weights)) throw new Error('Dữ liệu khối lượng trong phiếu cân không hợp lệ.');
    const weights = row.weights.map((weight) => {
      const value = Number(weight);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error('Dữ liệu khối lượng trong phiếu cân không hợp lệ.');
      }
      return value;
    });
    return {
      ma: String(row.ma || '').trim().toUpperCase(),
      kho: String(row.kho || '').trim(),
      weights
    };
  });
  const totalTruckWeight = Number(rows.reduce(
    (total, row) => total + row.weights.reduce((subtotal, weight) => subtotal + weight, 0),
    0
  ).toFixed(2));
  if (!Number.isFinite(totalTruckWeight) || totalTruckWeight <= 0) {
    throw new Error('Tổng khối lượng đã cân phải lớn hơn 0.');
  }

  const ttchValue = String(payload.ttchSlip ?? '').trim();
  const ttchSlip = ttchValue ? Number(ttchValue) : null;
  if (ttchSlip !== null && (!Number.isFinite(ttchSlip) || ttchSlip < 0)) {
    throw new Error('Giá trị Phiếu TTCH không hợp lệ.');
  }

  const weightCols = Number(payload.weightCols);
  const slip = {
    lotCode,
    dateTime,
    plateNumber: vehiclePlate,
    ttchSlip,
    lots: Array.isArray(payload.lots)
      ? payload.lots.map((lot) => ({
        short: String(lot?.short || '').trim().toUpperCase(),
        detail: String(lot?.detail || '').trim().toUpperCase()
      }))
      : [],
    weightCols: Number.isInteger(weightCols) && weightCols >= 5 && weightCols <= 11 ? weightCols : 11,
    rows
  };

  return { dateTime, vehiclePlate, totalTruckWeight, slip };
}

async function saveWeighingRecord({ allowExisting = false } = {}) {
  if (submitting) return null;
  submitting = true;
  elements.save.disabled = true;

  try {
    const user = getCurrentUser() || await waitForAuth();
    if (!user) throw new Error('Đăng nhập để lưu phiếu cân và mã lô.');

    const lotCode = String(elements.lotCode.value || '').trim().toUpperCase();
    if (!LOT_CODE_PATTERN.test(lotCode)) {
      elements.lotCode.focus();
      throw new Error('Mã lô chỉ gồm chữ in hoa, số và dấu gạch ngang; dài 3–80 ký tự.');
    }

    const payload = readSavedWeighing();
    const record = buildWeighingRecord(payload, lotCode);
    const recordRef = doc(db, COLLECTION_NAME, lotCode);
    const existing = await getDoc(recordRef);
    if (existing.exists()) {
      if (allowExisting) return lotCode;
      throw new Error(`Mã lô ${lotCode} đã được lưu.`);
    }

    await setDoc(recordRef, record);
    showToast(`Đã lưu phiếu cân và mã lô ${lotCode}.`, 'success');
    return lotCode;
  } catch (error) {
    console.error('Could not save dragon fruit weighing record:', error);
    showToast(error?.message || 'Không lưu được phiếu cân. Kiểm tra kết nối và quyền truy cập.', 'error');
    return null;
  } finally {
    submitting = false;
    elements.save.disabled = false;
  }
}

async function createPhieu() {
  const lotCode = await saveWeighingRecord({ allowExisting: true });
  if (!lotCode) return;
  window.location.href = `./traceability-thanh-long.html?lotCode=${encodeURIComponent(lotCode)}`;
}

elements.create.addEventListener('click', createPhieu);

document.addEventListener('weighing-saved', () => {
  saveWeighingRecord().catch((error) => {
    console.error('Dragon fruit weighing record save failed:', error);
    showToast('Có lỗi khi lưu phiếu cân. Vui lòng thử lại.', 'error');
  });
});
