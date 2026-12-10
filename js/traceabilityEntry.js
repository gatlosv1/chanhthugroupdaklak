import { db } from './firebase.js';
import { waitForAuth } from './auth.js';
import { ensureUserDocument } from './userService.js';
import { getUserProfile } from './firestore.js';
import { requirePageAccess } from './pageAccess.js';
import { isPrivilegedRole } from './roleUtils.js';
import { stageName } from './traceability/workflow.js';
import {
  collection,
  enableIndexedDbPersistence,
  limit,
  onSnapshot,
  orderBy,
  query
} from 'https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js';
import { getFunctions, httpsCallable } from 'https://www.gstatic.com/firebasejs/10.13.0/firebase-functions.js';

/* ------------------------------------------------------------------ */
/* Cấu hình                                                            */
/* ------------------------------------------------------------------ */

const FUNCTIONS_REGION = 'asia-southeast1';
const INTAKE_STAGE_ID = 'SORT_1';
const LIST_LIMIT = 200;
const CREATE_TIMEOUT_MS = 30000;
const TOAST_MS = { success: 4000, info: 4000, error: 8000 };
// Khớp với quy tắc kiểm tra ở Cloud Function createIncomingLot.
const LOT_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,79}$/;
// Trang nhập hàng có thể dùng chung script này cho nhiều loại sản phẩm (xoài, sầu riêng...);
// nguồn phiếu cân và bộ lọc "Loại hàng" được cấu hình qua data-* trên <body>.
const WEIGHING_COLLECTION = document.body.dataset.weighingCollection || 'mangoWeighingRecords';
const WEIGHING_SOURCE_LABEL = document.body.dataset.weighingSourceLabel || 'Cân xoài xuống xe';
const PRODUCT_KEYWORDS = (document.body.dataset.productKeywords || '')
  .split(',')
  .map((keyword) => normalizeText(keyword.trim()))
  .filter(Boolean);

const createIncomingLot = httpsCallable(getFunctions(undefined, FUNCTIONS_REGION), 'createIncomingLot', {
  timeout: CREATE_TIMEOUT_MS
});
const deleteIncomingLot = httpsCallable(getFunctions(undefined, FUNCTIONS_REGION), 'deleteIncomingLot', {
  timeout: CREATE_TIMEOUT_MS
});
const setDeletePassword = httpsCallable(getFunctions(undefined, FUNCTIONS_REGION), 'setDeletePassword', {
  timeout: CREATE_TIMEOUT_MS
});
const getDeletePasswordStatus = httpsCallable(getFunctions(undefined, FUNCTIONS_REGION), 'getDeletePasswordStatus', {
  timeout: CREATE_TIMEOUT_MS
});
const MIN_PASSWORD_LENGTH = 4;

const $ = (id) => document.getElementById(id);

const elements = {
  connection: $('connectionStatus'),
  toastRegion: $('toastRegion'),
  department: $('departmentLabel'),
  operator: $('operatorLabel'),
  noAccessPanel: $('noAccessPanel'),
  noAccessMessage: $('noAccessMessage'),
  createPanel: $('createLotPanel'),
  form: $('createLotForm'),
  submit: $('createLotBtn'),
  reset: $('resetFormBtn'),
  listPanel: $('intakeListPanel'),
  rows: $('intakeRows'),
  count: $('intakeCount'),
  search: $('searchInput'),
  dateFilter: $('dateFilter'),
  clearFilter: $('clearFilterBtn'),
  refresh: $('refreshBtn'),
  emptyState: $('emptyState'),
  emptyTitle: $('emptyTitle'),
  emptyHint: $('emptyHint'),
  actionsHeader: $('actionsHeader'),
  generatedPanel: $('generatedPanel'),
  generatedHead: $('generatedHead'),
  generatedRows: $('generatedRows'),
  generatedCount: $('generatedCount'),
  generatedEmpty: $('generatedEmpty'),
  weighingRecordSearch: $('weighingRecordSearch'),
  weighingRecordOptions: $('weighingRecordOptions'),
  weighingRecordHint: $('weighingRecordHint'),
  weighingRecordTtch: $('weighingRecordTtch')
};

const fields = {
  lotCode: { input: $('newLotCode'), error: $('newLotCodeError') },
  receivedDate: { input: $('newLotDate'), error: $('newLotDateError') },
  vehiclePlate: { input: $('newLotPlate'), error: $('newLotPlateError') },
  productType: { input: $('newLotProduct'), error: $('newLotProductError') },
  origin: { input: $('newLotOrigin'), error: $('newLotOriginError') },
  initialKg: { input: $('newLotKg'), error: $('newLotKgError') },
  note: { input: $('newLotNote'), error: null }
};

const state = {
  lots: [],
  weighingRecords: [],
  canDelete: false,
  isDev: false,
  stopListening: null,
  stopWeighingRecordsListening: null,
  submitting: false,
  sort: { key: 'createdAt', dir: 'desc' }
};

const STATUS_LABELS = {
  waiting: 'Đang chờ',
  completed: 'Hoàn thành',
  rejected: 'Loại bỏ'
};

function createdAtMillis(lot) {
  const value = lot.createdAt;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  return Number.isFinite(value?.seconds) ? value.seconds * 1000 : 0;
}

function formatDateTime(millis) {
  if (!millis) return '-';
  const date = new Date(millis);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parentLotCode(lot) {
  const split = (lot.history || []).find((entry) => entry.action === 'SPLIT_FROM_PARENT');
  return split?.kgData?.parentLotCode || '';
}

// Cột của bảng dữ liệu tự động: value dùng để sắp xếp, text dùng để hiển thị.
const GENERATED_COLUMNS = [
  { key: 'lotCode', label: 'Mã lot', value: (lot) => lot.lotCode || lot.id, text: (lot) => lot.lotCode || lot.id },
  { key: 'parent', label: 'Lô gốc', value: parentLotCode, text: (lot) => parentLotCode(lot) || '-' },
  {
    key: 'stage',
    label: 'Công đoạn',
    value: (lot) => stageName(lot.currentStage || lot.pendingStageId || lot.lastStageId),
    text: (lot) => stageName(lot.currentStage || lot.pendingStageId || lot.lastStageId)
  },
  {
    key: 'status',
    label: 'Trạng thái',
    value: (lot) => STATUS_LABELS[lot.status] || lot.status || '',
    text: (lot) => STATUS_LABELS[lot.status] || lot.status || '-'
  },
  { key: 'receivedDate', label: 'Ngày nhập hàng', value: (lot) => lot.intake?.receivedDate || '', text: (lot) => formatDate(lot.intake?.receivedDate) },
  { key: 'vehiclePlate', label: 'Biển số xe', value: (lot) => lot.intake?.vehiclePlate || '', text: (lot) => lot.intake?.vehiclePlate || '-' },
  { key: 'productType', label: 'Loại hàng', value: (lot) => lot.intake?.productType || '', text: (lot) => lot.intake?.productType || '-' },
  { key: 'origin', label: 'Vùng / Cửa khẩu nhập hàng', value: (lot) => lot.intake?.origin || '', text: (lot) => lot.intake?.origin || '-' },
  { key: 'initialKg', label: 'KL ban đầu (kg)', numeric: true, value: (lot) => Number(lot.intake?.initialKg) || 0, text: (lot) => formatKg(lot.intake?.initialKg) },
  { key: 'currentKg', label: 'KL hiện tại (kg)', numeric: true, value: (lot) => Number(lot.currentKg) || 0, text: (lot) => formatKg(lot.currentKg) },
  { key: 'createdAt', label: 'Thời gian tạo', value: createdAtMillis, text: (lot) => formatDateTime(createdAtMillis(lot)) }
];

/** Lô nhập tay: không có lô cha. Lô tạo tự động từ công đoạn luôn có parentLotIds. */
function isGeneratedLot(lot) {
  return Array.isArray(lot.parentLotIds) && lot.parentLotIds.length > 0;
}

/* ------------------------------------------------------------------ */
/* Tiện ích                                                            */
/* ------------------------------------------------------------------ */

function resolveDepartmentId(profile) {
  if (profile?.departmentId) return profile.departmentId;
  const department = String(profile?.department || '').trim().toUpperCase();
  if (department.includes('SƠ CHẾ')) return 'PREPROCESS';
  if (department.includes('CHẾ BIẾN')) return 'PROCESSING';
  if (department.includes('CẤP ĐÔNG') || department.includes('ĐÓNG GÓI')) return 'FREEZE_PACK';
  if (department.includes('KHO')) return 'COLD_STORAGE';
  return '';
}

/** Ngày hôm nay theo giờ máy, định dạng yyyy-mm-dd cho input[type=date]. */
function todayValue() {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  return now.toISOString().slice(0, 10);
}

function formatDate(value) {
  const [year, month, day] = String(value || '').split('-');
  return year && month && day ? `${day}/${month}/${year}` : '-';
}

function formatKg(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? number.toLocaleString('vi-VN', { maximumFractionDigits: 2 })
    : '-';
}

/** Như formatKg nhưng hiện 0 thay vì "-" (dùng cho cột tồn / đã xuất). */
function formatKgOrZero(value) {
  return Number(value) > 0 ? formatKg(value) : '0';
}

/** Tồn = khối lượng còn trong lô; đã xuất = khối lượng ban đầu trừ phần còn lại. */
function getLotBalance(lot) {
  const initial = Number(lot.intake?.initialKg) || 0;
  const hasCurrent = lot.currentKg !== undefined && lot.currentKg !== null && Number.isFinite(Number(lot.currentKg));
  const remaining = hasCurrent ? Math.min(Math.max(Number(lot.currentKg), 0), initial) : initial;
  return {
    remaining: Math.round(remaining * 1000) / 1000,
    exported: Math.round((initial - remaining) * 1000) / 1000
  };
}

/** Bỏ dấu + chữ thường để tìm kiếm tiếng Việt không phân biệt dấu. */
function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

/** Khi có cấu hình data-product-keywords: chỉ giữ lô có "Loại hàng" khớp từ khoá (không dấu). */
function matchesProductFilter(lot) {
  if (!PRODUCT_KEYWORDS.length) return true;
  const productType = normalizeText(lot.intake?.productType || '');
  return PRODUCT_KEYWORDS.some((keyword) => productType.includes(keyword));
}

function setHidden(element, hidden) {
  element.classList.toggle('is-hidden', hidden);
}

/* ------------------------------------------------------------------ */
/* Thông báo & trạng thái kết nối                                      */
/* ------------------------------------------------------------------ */

/** Hiện thông báo nổi và tự ẩn sau vài giây. type: success | error | info. */
function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast toast--${type}`;
  toast.textContent = message;
  elements.toastRegion.append(toast);

  const dismiss = () => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 300);
  };
  const timer = setTimeout(dismiss, TOAST_MS[type] || TOAST_MS.info);
  toast.addEventListener('click', () => {
    clearTimeout(timer);
    dismiss();
  });
}

function setConnection(label, offline = false) {
  elements.connection.textContent = label;
  elements.connection.classList.toggle('connection--offline', offline);
}

/**
 * Chuyển lỗi kỹ thuật thành thông báo dễ hiểu, phân biệt:
 * mạng, quyền, dữ liệu không hợp lệ (từ Cloud Function) và lỗi hệ thống.
 */
function describeError(error, fallback) {
  const code = String(error?.code || '').replace(/^functions\//, '');
  const serverMessage = String(error?.message || '').trim();

  if (!navigator.onLine || code === 'unavailable' || code === 'deadline-exceeded') {
    return 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.';
  }
  switch (code) {
    case 'unauthenticated':
      return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
    case 'permission-denied':
      return 'Bạn không có quyền thực hiện thao tác này.';
    case 'already-exists':
    case 'invalid-argument':
    case 'failed-precondition':
      // Cloud Function đã trả sẵn thông báo tiếng Việt cụ thể.
      return serverMessage || fallback;
    case 'internal':
      return 'Hệ thống gặp lỗi hoặc đang bị chặn quyền gọi hàm. Thử lại sau hoặc báo quản trị viên.';
    default:
      return serverMessage && serverMessage !== 'internal' ? serverMessage : fallback;
  }
}

/* ------------------------------------------------------------------ */
/* Form: chuẩn hóa & kiểm tra dữ liệu                                  */
/* ------------------------------------------------------------------ */

function clearFieldError(name) {
  const { input, error } = fields[name];
  input.removeAttribute('aria-invalid');
  if (error) error.textContent = '';
}

function setFieldError(name, message) {
  const { input, error } = fields[name];
  input.setAttribute('aria-invalid', 'true');
  if (error) error.textContent = message;
}

/** Ép chữ hoa khi gõ nhưng giữ nguyên vị trí con trỏ. */
function bindUppercase(input, { stripSpaces = false } = {}) {
  input.addEventListener('input', () => {
    const position = input.selectionStart;
    let value = input.value.toUpperCase();
    if (stripSpaces) value = value.replace(/\s+/g, '');
    if (value !== input.value) {
      const removed = input.value.length - value.length;
      input.value = value;
      input.setSelectionRange(Math.max(0, position - removed), Math.max(0, position - removed));
    }
  });
}

function readFormValues() {
  return {
    lotCode: fields.lotCode.input.value.trim().toUpperCase(),
    receivedDate: fields.receivedDate.input.value,
    vehiclePlate: fields.vehiclePlate.input.value.trim().toUpperCase(),
    productType: fields.productType.input.value.trim(),
    origin: fields.origin.input.value.trim(),
    initialKg: Number(fields.initialKg.input.value),
    note: fields.note.input.value.trim()
  };
}

/** Trả về object { tênTrường: thôngBáoLỗi }; rỗng nếu hợp lệ. */
function validate(values) {
  const errors = {};
  if (!values.lotCode) errors.lotCode = 'Nhập mã lô.';
  else if (!LOT_CODE_PATTERN.test(values.lotCode)) {
    errors.lotCode = 'Mã lô chỉ gồm chữ in hoa, số, dấu gạch ngang; dài 3–80 ký tự.';
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.receivedDate)) errors.receivedDate = 'Chọn ngày nhập hàng.';
  else if (values.receivedDate > todayValue()) errors.receivedDate = 'Ngày nhập hàng không được ở tương lai.';

  if (!values.vehiclePlate) errors.vehiclePlate = 'Nhập biển số xe.';
  if (!values.productType) errors.productType = 'Nhập loại hàng.';
  if (!values.origin) errors.origin = 'Nhập vùng hoặc cửa khẩu nhập hàng.';

  if (!fields.initialKg.input.value.trim()) errors.initialKg = 'Nhập khối lượng.';
  else if (!Number.isFinite(values.initialKg) || values.initialKg <= 0) {
    errors.initialKg = 'Khối lượng phải lớn hơn 0.';
  }
  return errors;
}

function resetForm() {
  elements.form.reset();
  Object.keys(fields).forEach(clearFieldError);
  fields.receivedDate.input.value = todayValue();
  elements.weighingRecordHint.textContent = 'Chọn mã lô để tự điền ngày, biển số, tổng cân và Phiếu TTCH.';
}

function renderWeighingRecordOptions() {
  const fragment = document.createDocumentFragment();
  state.weighingRecords.forEach((record) => {
    const option = document.createElement('option');
    option.value = record.lotCode;
    option.label = `${formatDate(String(record.dateTime || '').slice(0, 10))} · ${record.vehiclePlate || '-'} · ${formatKg(record.totalTruckWeight)} kg`;
    fragment.append(option);
  });
  elements.weighingRecordOptions.replaceChildren(fragment);
  elements.weighingRecordHint.textContent = state.weighingRecords.length
    ? 'Chọn mã lô để tự điền ngày, biển số, tổng cân và Phiếu TTCH.'
    : `Chưa có mã lô nào được lưu từ phiếu ${WEIGHING_SOURCE_LABEL}.`;
}

function applyWeighingRecord(code) {
  const lotCode = String(code || '').trim().toUpperCase();
  const record = state.weighingRecords.find((item) => item.lotCode === lotCode);
  if (!record) return;

  fields.lotCode.input.value = record.lotCode;
  fields.receivedDate.input.value = String(record.dateTime || '').slice(0, 10);
  fields.vehiclePlate.input.value = record.vehiclePlate || '';
  fields.initialKg.input.value = String(Number(record.totalTruckWeight) || '');
  const ttchSlip = record.slip?.ttchSlip;
  elements.weighingRecordTtch.value = ttchSlip === null || ttchSlip === undefined ? '' : String(ttchSlip);
  elements.weighingRecordHint.textContent = `Đã chọn mã lô ${record.lotCode}. Có thể bổ sung loại hàng và vùng/cửa khẩu.`;
  ['lotCode', 'receivedDate', 'vehiclePlate', 'initialKg'].forEach(clearFieldError);
}

function setSubmitting(submitting) {
  state.submitting = submitting;
  elements.submit.disabled = submitting;
  elements.reset.disabled = submitting;
  elements.submit.classList.toggle('is-loading', submitting);
  elements.submit.querySelector('.btn-label').textContent = submitting
    ? 'Đang tạo lô...'
    : 'Tạo lô và đưa vào Phân loại xuống xe';
}

async function handleSubmit(event) {
  event.preventDefault();
  if (state.submitting) return;

  const values = readFormValues();
  const errors = validate(values);
  Object.keys(fields).forEach(clearFieldError);
  const invalidNames = Object.keys(errors);
  if (invalidNames.length) {
    invalidNames.forEach((name) => setFieldError(name, errors[name]));
    fields[invalidNames[0]].input.focus();
    showToast('Vui lòng kiểm tra lại các trường được đánh dấu.', 'error');
    return;
  }
  // Cloud Function không xếp hàng khi offline nên chặn sớm để người dùng biết.
  if (!navigator.onLine) {
    showToast('Đang ngoại tuyến. Cần có mạng để tạo lô mới.', 'error');
    return;
  }

  setSubmitting(true);
  try {
    const result = await createIncomingLot({ ...values, stageId: INTAKE_STAGE_ID });
    const lotCode = result.data?.lotCode || values.lotCode;
    resetForm();
    fields.lotCode.input.focus();
    showToast(`Đã tạo lô ${lotCode} và đưa vào hàng chờ Phân loại xuống xe.`, 'success');
  } catch (error) {
    console.error('createIncomingLot failed:', error);
    const message = describeError(error, 'Không thể tạo lô. Vui lòng thử lại.');
    // Mã lô trùng là lỗi của riêng trường mã lô, đánh dấu để người dùng sửa nhanh.
    if (String(error?.code || '').endsWith('already-exists')) {
      setFieldError('lotCode', message);
      fields.lotCode.input.focus();
    }
    showToast(message, 'error');
  } finally {
    setSubmitting(false);
  }
}

/* ------------------------------------------------------------------ */
/* Danh sách lô nhập                                                   */
/* ------------------------------------------------------------------ */

function matchesFilters(lot) {
  const keyword = normalizeText(elements.search.value.trim());
  const date = elements.dateFilter.value;
  const intake = lot.intake || {};
  if (date && intake.receivedDate !== date) return false;
  if (!keyword) return true;
  const haystack = normalizeText([lot.lotCode, intake.vehiclePlate, intake.productType, intake.origin].join(' '));
  return haystack.includes(keyword);
}

function createDeleteCell(lot) {
  const cell = document.createElement('td');
  cell.className = 'col-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'danger-action';
  button.textContent = 'Xoá';
  button.setAttribute('aria-label', `Xoá lô ${lot.lotCode || lot.id}`);
  button.addEventListener('click', () => handleDelete(lot));
  cell.append(button);
  return cell;
}

function renderList() {
  const manualLots = state.lots.filter((lot) => !isGeneratedLot(lot));
  const lots = manualLots.filter(matchesFilters);
  const hasFilter = Boolean(elements.search.value.trim() || elements.dateFilter.value);
  elements.count.textContent = hasFilter ? `${lots.length}/${manualLots.length}` : String(manualLots.length);
  elements.rows.replaceChildren();
  renderGeneratedList(hasFilter);

  const isEmpty = lots.length === 0;
  setHidden(elements.emptyState, !isEmpty);
  elements.rows.closest('.table-wrap').classList.toggle('is-hidden', isEmpty);
  if (isEmpty) {
    elements.emptyTitle.textContent = hasFilter ? 'Không có lô phù hợp' : 'Chưa có lô nhập hàng nào';
    elements.emptyHint.textContent = hasFilter
      ? 'Thử đổi từ khóa hoặc bấm "Xóa lọc".'
      : 'Các lô nhập tay sẽ xuất hiện tại đây ngay lập tức.';
    return;
  }

  const fragment = document.createDocumentFragment();
  lots.forEach((lot, index) => {
    const intake = lot.intake || {};
    const balance = getLotBalance(lot);
    const row = document.createElement('tr');
    [
      [index + 1],
      [lot.lotCode || lot.id],
      [formatDate(intake.receivedDate)],
      [intake.vehiclePlate || '-'],
      [intake.productType || '-'],
      [intake.origin || '-'],
      [formatKg(intake.initialKg), 'num'],
      [formatKgOrZero(balance.remaining), 'num'],
      [formatKgOrZero(balance.exported), 'num']
    ].forEach(([text, className]) => {
      const cell = document.createElement('td');
      cell.textContent = text;
      if (className) cell.className = className;
      row.append(cell);
    });
    if (state.canDelete) row.append(createDeleteCell(lot));
    fragment.append(row);
  });
  elements.rows.append(fragment);
}

function compareValues(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'vi', { numeric: true, sensitivity: 'base' });
}

function renderGeneratedHead() {
  const cells = [Object.assign(document.createElement('th'), { textContent: 'STT' })];
  GENERATED_COLUMNS.forEach((column) => {
    const active = state.sort.key === column.key;
    const th = document.createElement('th');
    th.setAttribute('aria-sort', active ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `sort-btn${active ? ' is-active' : ''}`;
    button.textContent = column.label;
    const arrow = document.createElement('span');
    arrow.className = 'sort-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = active ? (state.sort.dir === 'asc' ? '▲' : '▼') : '↕';
    button.append(arrow);
    button.addEventListener('click', () => {
      state.sort = {
        key: column.key,
        dir: active && state.sort.dir === 'asc' ? 'desc' : 'asc'
      };
      renderList();
    });
    th.append(button);
    cells.push(th);
  });
  if (state.canDelete) {
    cells.push(Object.assign(document.createElement('th'), { textContent: 'Thao tác', className: 'col-actions' }));
  }
  elements.generatedHead.replaceChildren(...cells);
}

/** Bảng "cơ sở dữ liệu" chỉ-đọc cho các lô phát sinh tự động từ công đoạn. */
function renderGeneratedList(hasFilter) {
  const generatedLots = state.lots.filter(isGeneratedLot);
  const lots = generatedLots.filter(matchesFilters);
  elements.generatedCount.textContent = hasFilter ? `${lots.length}/${generatedLots.length}` : String(generatedLots.length);
  renderGeneratedHead();
  elements.generatedRows.replaceChildren();

  const isEmpty = lots.length === 0;
  setHidden(elements.generatedEmpty, !isEmpty);
  elements.generatedRows.closest('.table-wrap').classList.toggle('is-hidden', isEmpty);
  if (isEmpty) return;

  const column = GENERATED_COLUMNS.find((item) => item.key === state.sort.key) || GENERATED_COLUMNS[0];
  const direction = state.sort.dir === 'asc' ? 1 : -1;
  const sorted = [...lots].sort((a, b) => direction * compareValues(column.value(a), column.value(b)));

  const fragment = document.createDocumentFragment();
  sorted.forEach((lot, index) => {
    const row = document.createElement('tr');
    const first = document.createElement('td');
    first.textContent = index + 1;
    row.append(first);
    GENERATED_COLUMNS.forEach((item) => {
      const cell = document.createElement('td');
      cell.textContent = item.text(lot);
      if (item.numeric) cell.className = 'num';
      row.append(cell);
    });
    if (state.canDelete) row.append(createDeleteCell(lot));
    fragment.append(row);
  });
  elements.generatedRows.append(fragment);
}

/* ------------------------------------------------------------------ */
/* Hộp thoại mật khẩu                                                  */
/* ------------------------------------------------------------------ */

const pw = {
  dialog: $('pwDialog'),
  form: $('pwForm'),
  title: $('pwTitle'),
  message: $('pwMessage'),
  currentWrap: $('pwCurrentWrap'),
  currentLabel: $('pwCurrentLabel'),
  current: $('pwCurrent'),
  newWrap: $('pwNewWrap'),
  next: $('pwNew'),
  confirmWrap: $('pwConfirmWrap'),
  confirm: $('pwConfirm'),
  error: $('pwError'),
  cancel: $('pwCancel'),
  submit: $('pwSubmit')
};
let pwHandler = null;

/**
 * Mở hộp thoại nhập mật khẩu. onSubmit({ current, next }) chạy khi bấm xác nhận;
 * nếu ném lỗi thì hiện lỗi ngay trong hộp thoại, nếu thành công thì tự đóng.
 */
function openPasswordDialog({ title, message = '', currentLabel = '', askNew = false, submitLabel = 'Xác nhận' }, onSubmit) {
  pw.title.textContent = title;
  pw.message.textContent = message;
  pw.currentLabel.textContent = currentLabel;
  setHidden(pw.currentWrap, !currentLabel);
  setHidden(pw.newWrap, !askNew);
  setHidden(pw.confirmWrap, !askNew);
  pw.form.reset();
  pw.error.textContent = '';
  pw.submit.textContent = submitLabel;
  pwHandler = { askNew, hasCurrent: Boolean(currentLabel), onSubmit };
  if (!pw.dialog.open) pw.dialog.showModal();
  (currentLabel ? pw.current : pw.next).focus();
}

function closePasswordDialog() {
  pwHandler = null;
  if (pw.dialog.open) pw.dialog.close();
}

async function submitPasswordDialog(event) {
  event.preventDefault();
  const handler = pwHandler;
  if (!handler || pw.submit.disabled) return;

  const values = { current: pw.current.value, next: pw.next.value };
  if (handler.hasCurrent && !values.current) {
    pw.error.textContent = 'Nhập mật khẩu.';
    return;
  }
  if (handler.askNew) {
    if (values.next.length < MIN_PASSWORD_LENGTH) {
      pw.error.textContent = `Mật khẩu mới cần ít nhất ${MIN_PASSWORD_LENGTH} ký tự.`;
      return;
    }
    if (values.next !== pw.confirm.value) {
      pw.error.textContent = 'Hai lần nhập mật khẩu mới không khớp.';
      return;
    }
  }

  pw.error.textContent = '';
  pw.submit.disabled = true;
  pw.cancel.disabled = true;
  try {
    await handler.onSubmit(values);
    if (pwHandler === handler) closePasswordDialog();
  } catch (error) {
    // onSubmit có thể đã mở một hộp thoại khác (ví dụ chưa có mật khẩu xoá).
    if (pwHandler === handler) pw.error.textContent = error.message || 'Có lỗi xảy ra. Vui lòng thử lại.';
  } finally {
    pw.submit.disabled = false;
    pw.cancel.disabled = false;
  }
}

/** Lỗi mật khẩu từ máy chủ đã có thông báo tiếng Việt cụ thể nên dùng nguyên văn. */
function passwordErrorMessage(error, fallback) {
  const reason = error?.details?.reason;
  if (reason === 'WRONG_DELETE_PASSWORD') return error.message;
  return describeError(error, fallback);
}

function openSetPasswordDialog(configured) {
  openPasswordDialog(
    {
      title: configured ? 'Tạo lại mật khẩu xoá' : 'Đặt mật khẩu xoá',
      message: 'Mật khẩu này sẽ được hỏi mỗi khi xoá dữ liệu.',
      askNew: true,
      submitLabel: 'Lưu mật khẩu'
    },
    async ({ next }) => {
      try {
        await setDeletePassword({ newPassword: next });
      } catch (error) {
        console.error('setDeletePassword failed:', error);
        throw new Error(passwordErrorMessage(error, 'Không thể lưu mật khẩu. Vui lòng thử lại.'));
      }
      showToast('Đã lưu mật khẩu xoá.', 'success');
    }
  );
}

async function handleSetPasswordClick() {
  if (!state.isDev) {
    showToast('Chỉ dev mới được đặt hoặc tạo lại mật khẩu xoá.', 'error');
    return;
  }
  if (!navigator.onLine) {
    showToast('Đang ngoại tuyến. Cần có mạng để đặt mật khẩu.', 'error');
    return;
  }
  try {
    const result = await getDeletePasswordStatus();
    openSetPasswordDialog(Boolean(result.data?.configured));
  } catch (error) {
    console.error('getDeletePasswordStatus failed:', error);
    showToast(describeError(error, 'Không thể kiểm tra mật khẩu xoá.'), 'error');
  }
}

/** Xoá một lô (chỉ admin/dev, có mật khẩu). Danh sách tự cập nhật nhờ onSnapshot. */
function handleDelete(lot) {
  const lotCode = lot.lotCode || lot.id;
  if (!state.canDelete) {
    showToast('Chỉ admin mới được xoá dữ liệu.', 'error');
    return;
  }
  if (!navigator.onLine) {
    showToast('Đang ngoại tuyến. Cần có mạng để xoá lô.', 'error');
    return;
  }
  const message = `Xoá lô ${lotCode}?\nCác lô con và công đoạn sau của lô này cũng sẽ bị xoá. Thao tác này không thể hoàn tác.`;
  if (!window.confirm(message)) return;

  openPasswordDialog(
    { title: `Xoá lô ${lotCode}`, message: 'Nhập mật khẩu xoá để xoá lô và toàn bộ công đoạn sau.', currentLabel: 'Mật khẩu xoá', submitLabel: 'Xoá' },
    async ({ current }) => {
      let result;
      try {
        result = await deleteIncomingLot({ lotId: lot.id, password: current });
      } catch (error) {
        if (error?.details?.reason === 'NO_DELETE_PASSWORD') {
          closePasswordDialog();
          if (!state.isDev) {
            showToast('Chưa có mật khẩu xoá. Nhờ dev đặt mật khẩu.', 'error');
            return;
          }
          showToast('Chưa có mật khẩu xoá. Hãy đặt mật khẩu trước.', 'info');
          openSetPasswordDialog(false);
          return;
        }
        console.error('deleteIncomingLot failed:', error);
        throw new Error(passwordErrorMessage(error, 'Không thể xoá lô. Vui lòng thử lại.'));
      }
      const extra = Number(result?.data?.deletedLots) - 1;
      showToast(extra > 0 ? `Đã xoá lô ${lotCode} và ${extra} lô ở công đoạn sau.` : `Đã xoá lô ${lotCode}.`, 'success');
    }
  );
}

/** Hủy listener hiện tại (nếu có) để không bị rò rỉ hoặc nhân đôi. */
function stopListening() {
  if (state.stopListening) {
    state.stopListening();
    state.stopListening = null;
  }
  if (state.stopWeighingRecordsListening) {
    state.stopWeighingRecordsListening();
    state.stopWeighingRecordsListening = null;
  }
}

function startListening() {
  stopListening();
  setRefreshing(true);
  const lotsQuery = query(collection(db, 'lots'), orderBy('createdAt', 'desc'), limit(LIST_LIMIT));
  state.stopListening = onSnapshot(
    lotsQuery,
    { includeMetadataChanges: true },
    (snapshot) => {
      // Dữ liệu từ cache khi máy offline nghĩa là chưa đồng bộ được với máy chủ.
      if (snapshot.metadata.fromCache && !navigator.onLine) setConnection('Đang ngoại tuyến', true);
      else setConnection('Đã kết nối');
      state.lots = snapshot.docs
        .map((document) => ({ id: document.id, ...document.data() }))
        .filter(matchesProductFilter);
      renderList();
      setRefreshing(false);
    },
    (error) => {
      console.error('Lots listener failed:', error);
      setConnection('Mất kết nối', true);
      setRefreshing(false);
      showToast(describeError(error, 'Không tải được danh sách nhập hàng.'), 'error');
    }
  );
  startListeningWeighingRecords();
}

let pendingWeighingLotCode = new URLSearchParams(window.location.search).get('lotCode');

function startListeningWeighingRecords() {
  if (state.stopWeighingRecordsListening) state.stopWeighingRecordsListening();
  const recordsQuery = query(collection(db, WEIGHING_COLLECTION), orderBy('dateTime', 'desc'));
  state.stopWeighingRecordsListening = onSnapshot(
    recordsQuery,
    (snapshot) => {
      state.weighingRecords = snapshot.docs.map((document) => ({
        ...document.data(),
        lotCode: document.id
      }));
      renderWeighingRecordOptions();
      if (pendingWeighingLotCode && state.weighingRecords.some((record) => record.lotCode === pendingWeighingLotCode)) {
        const lotCode = pendingWeighingLotCode;
        pendingWeighingLotCode = null;
        elements.weighingRecordSearch.value = lotCode;
        applyWeighingRecord(lotCode);
      }
    },
    (error) => {
      console.error('Weighing records listener failed:', error);
      elements.weighingRecordHint.textContent = 'Không tải được danh sách mã lô phiếu cân.';
      showToast(describeError(error, 'Không tải được danh sách mã lô phiếu cân.'), 'error');
    }
  );
}

function setRefreshing(refreshing) {
  elements.refresh.disabled = refreshing;
  elements.refresh.textContent = refreshing ? 'Đang tải...' : 'Làm mới';
}

function clearFilters() {
  elements.search.value = '';
  elements.dateFilter.value = '';
  renderList();
}

/* ------------------------------------------------------------------ */
/* Khởi tạo                                                            */
/* ------------------------------------------------------------------ */

function showNoAccess(message) {
  elements.noAccessMessage.textContent = message;
  setHidden(elements.noAccessPanel, false);
  setHidden(elements.createPanel, true);
  setHidden(elements.listPanel, true);
  setHidden(elements.generatedPanel, true);
}

async function initialise() {
  try {
    await enableIndexedDbPersistence(db);
  } catch (error) {
    // Nhiều tab hoặc trình duyệt không hỗ trợ: vẫn chạy bình thường, chỉ mất chế độ offline.
    console.warn('Offline persistence is unavailable:', error.code || error);
  }

  const user = await waitForAuth();
  if (!user) {
    window.location.href = './login.html';
    return;
  }

  const profile = (await ensureUserDocument()) || (await getUserProfile(user.uid));
  const role = profile?.role || 'staff';
  const departmentId = resolveDepartmentId(profile);
  elements.operator.textContent = profile?.name || user.email || 'Nhân viên';
  elements.department.textContent = departmentId || (['admin', 'dev'].includes(role) ? 'Quản trị' : profile?.department || 'Chưa gán bộ phận');
  setConnection(navigator.onLine ? 'Đã kết nối' : 'Đang ngoại tuyến', !navigator.onLine);

  try {
    await requirePageAccess(user, 'traceability');
  } catch (error) {
    showNoAccess(error?.message || 'Tài khoản của bạn chưa được cấp quyền dùng trang này. Vui lòng liên hệ quản lý.');
    return;
  }
  setHidden(elements.createPanel, false);
  setHidden(elements.listPanel, false);
  setHidden(elements.generatedPanel, false);
  state.canDelete = isPrivilegedRole(profile?.role);
  state.isDev = profile?.role === 'dev';
  document.querySelectorAll('[data-admin-only]').forEach((link) => { link.hidden = !state.canDelete; });
  setHidden(elements.actionsHeader, !state.canDelete);
  setHidden($('adminTools'), !state.canDelete);
  setHidden($('setDeletePasswordBtn'), !state.isDev);
  fields.receivedDate.input.value = todayValue();
  startListening();
}

/* ------------------------------------------------------------------ */
/* Sự kiện                                                             */
/* ------------------------------------------------------------------ */

bindUppercase(fields.lotCode.input, { stripSpaces: true });
bindUppercase(fields.vehiclePlate.input);
Object.keys(fields).forEach((name) => {
  fields[name].input.addEventListener('input', () => clearFieldError(name));
});

elements.form.addEventListener('submit', handleSubmit);
pw.form.addEventListener('submit', submitPasswordDialog);
pw.cancel.addEventListener('click', closePasswordDialog);
pw.dialog.addEventListener('close', () => { if (!pw.dialog.open) pwHandler = null; });
$('setDeletePasswordBtn').addEventListener('click', handleSetPasswordClick);
elements.reset.addEventListener('click', resetForm);
elements.refresh.addEventListener('click', startListening);
elements.clearFilter.addEventListener('click', clearFilters);
elements.search.addEventListener('input', renderList);
elements.dateFilter.addEventListener('input', renderList);
elements.weighingRecordSearch.addEventListener('change', () => {
  applyWeighingRecord(elements.weighingRecordSearch.value);
});
elements.weighingRecordSearch.addEventListener('input', () => {
  applyWeighingRecord(elements.weighingRecordSearch.value);
});

window.addEventListener('online', () => {
  setConnection('Đã kết nối');
  showToast('Đã có mạng trở lại.', 'info');
});
window.addEventListener('offline', () => setConnection('Đang ngoại tuyến', true));
window.addEventListener('pagehide', stopListening);

initialise().catch((error) => {
  console.error('Initialise failed:', error);
  setConnection('Lỗi khởi tạo', true);
  showToast(describeError(error, 'Không thể khởi tạo màn hình.'), 'error');
});
