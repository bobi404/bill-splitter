// Smart Bill Splitter frontend. Vanilla ES module, no build step.
// State lives in `state`, rendered into static HTML shells below.

import {
  computeSplit,
  formatRupiah,
  buildWhatsAppMessage,
} from '/shared/calc.js';

// ---------- helpers ----------

const $ = (sel) => document.querySelector(sel);
const uid = () =>
  (crypto.randomUUID && crypto.randomUUID()) ||
  `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseNum(str) {
  const digits = String(str ?? '').replace(/[^0-9]/g, '');
  if (!digits) return 0;
  return parseInt(digits, 10);
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const STORAGE_KEY = 'smart-bill-splitter-draft-v1';

// ---------- state ----------

let state = {
  receipt: null,
  participants: [], // [{id, name}]
  assignments: {}, // itemId -> [participantId]
  mode: 'byItem',
  customAmounts: {}, // participantId -> number
  paymentInfo: '',
  expanded: null, // participantId with open checklist
};

let imageDataUrl = null; // pending upload, not persisted (too large)
let analyzing = false;
let lastError = null;

// ---------- persistence (PRD F-07) ----------

function saveDraft() {
  try {
    const { expanded, ...persisted } = state;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
  } catch {
    // Storage unavailable or full: the app still works, it just will not remember.
  }
}

function loadDraft() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.receipt) return;
    state = {
      receipt: parsed.receipt,
      participants: Array.isArray(parsed.participants) ? parsed.participants : [],
      assignments: parsed.assignments && typeof parsed.assignments === 'object' ? parsed.assignments : {},
      mode: ['byItem', 'equally', 'custom'].includes(parsed.mode) ? parsed.mode : 'byItem',
      customAmounts: parsed.customAmounts && typeof parsed.customAmounts === 'object' ? parsed.customAmounts : {},
      paymentInfo: typeof parsed.paymentInfo === 'string' ? parsed.paymentInfo : '',
      expanded: null,
    };
  } catch {
    // Corrupt draft: start fresh rather than crash.
  }
}

let saveTimer = null;
function saveDraftSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDraft, 300);
}

// ---------- demo receipt (honest sample data, labeled as demo) ----------

const DEMO_RECEIPT = {
  merchantName: 'Warung Nusantara',
  items: [
    { name: 'Nasi Goreng Spesial', qty: 1, totalPrice: 35000 },
    { name: 'Ayam Bakar Madu', qty: 1, totalPrice: 42000 },
    { name: 'Es Teh Manis', qty: 3, totalPrice: 36000 },
    { name: 'Kerupuk Udang', qty: 2, totalPrice: 16000 },
  ],
  tax: 12900,
  serviceCharge: 9000,
  otherFees: 12000,
  discount: 25000,
  grandTotal: 137900,
};

// ---------- receipt normalization ----------

function normalizeReceipt(raw, source) {
  const num = (v) => Math.max(0, Math.round(Number(v) || 0));
  const items = (Array.isArray(raw.items) ? raw.items : []).map((it, i) => ({
    id: uid(),
    name: String(it.name || '').trim() || `Item ${i + 1}`,
    qty: Math.max(1, Math.round(Number(it.qty) || 1)),
    totalPrice: num(it.totalPrice),
  }));
  const receipt = {
    merchantName: String(raw.merchantName || '').trim(),
    items,
    tax: num(raw.tax),
    serviceCharge: num(raw.serviceCharge),
    otherFees: num(raw.otherFees),
    discount: num(raw.discount),
    grandTotal: num(raw.grandTotal),
    source,
  };
  if (receipt.grandTotal === 0 && receipt.items.length > 0) {
    const itemsSum = receipt.items.reduce((acc, it) => acc + it.totalPrice, 0);
    receipt.grandTotal =
      itemsSum + receipt.tax + receipt.serviceCharge + receipt.otherFees - receipt.discount;
  }
  return receipt;
}

function applyReceipt(raw, source) {
  state.receipt = normalizeReceipt(raw, source);
  state.mode = 'byItem';
  state.assignments = {};
  state.customAmounts = {};
  state.expanded = null;
  if (state.participants.length === 0) {
    state.participants = [{ id: uid(), name: 'You' }];
  }
  imageDataUrl = null;
  lastError = null;
  analyzing = false;
  showMainUi();
  renderAll();
  saveDraft();
  const details = $('#splitSection');
  if (details) details.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- section visibility ----------

function showMainUi() {
  $('#uploadCard').hidden = true;
  $('#loadingBox').hidden = true;
  $('#errorBox').hidden = true;
  $('#receiptCard').hidden = !state.receipt;
  $('#splitSection').hidden = !state.receipt;
  $('#resetBtn').hidden = false;
}

function showUploadUi() {
  $('#uploadCard').hidden = false;
  $('#loadingBox').hidden = true;
  $('#errorBox').hidden = true;
  $('#receiptCard').hidden = true;
  $('#splitSection').hidden = true;
  updateResetVisibility();
  updateUploadButtons();
}

function updateResetVisibility() {
  const hasFlow = Boolean(state.receipt || imageDataUrl || analyzing || lastError);
  $('#resetBtn').hidden = !hasFlow;
}

function updateUploadButtons() {
  const hasImage = Boolean(imageDataUrl);
  $('#previewBox').hidden = !hasImage;
  $('#analyzeBtn').hidden = !hasImage;
}

// ---------- rendering ----------

function renderAll() {
  renderReceipt();
  renderModeSwitcher();
  renderParticipants();
  renderBanner();
  renderCta();
  updateResetVisibility();
}

function sourceLabel(source) {
  if (source === 'ai') return 'Dibaca otomatis oleh AI. Periksa angkanya sebelum dibagi.';
  if (source === 'demo') return 'Data contoh untuk demo, bukan struk asli.';
  return 'Diisi manual.';
}

function renderReceipt() {
  if (!state.receipt) return;
  $('#grandTotalDisplay').textContent = formatRupiah(state.receipt.grandTotal);
  $('#receiptSource').textContent = sourceLabel(state.receipt.source);
  const merchantInput = $('#merchantInput');
  if (merchantInput.value !== state.receipt.merchantName) {
    merchantInput.value = state.receipt.merchantName;
  }
  const paymentInput = $('#paymentInput');
  if (paymentInput.value !== state.paymentInfo) {
    paymentInput.value = state.paymentInfo;
  }
}

function renderModeSwitcher() {
  document.querySelectorAll('.mode-pill').forEach((pill) => {
    pill.classList.toggle('active', pill.dataset.mode === state.mode);
    pill.setAttribute('aria-pressed', pill.dataset.mode === state.mode ? 'true' : 'false');
  });
  const hints = {
    byItem: 'Centang item milik tiap peserta. Item bersama dibagi rata, pajak dan biaya ikut rasio subtotal.',
    equally: 'Grand total dibagi rata ke semua peserta.',
    custom: 'Isi nominal per orang secara manual di kotak jumlah.',
  };
  $('#modeHint').textContent = hints[state.mode];
}

function splitResult() {
  return computeSplit({
    receipt: state.receipt,
    participants: state.participants,
    assignments: state.assignments,
    mode: state.mode,
    customAmounts: state.customAmounts,
  });
}

function avatarLetter(name) {
  const ch = String(name || '?').trim().charAt(0);
  return ch ? ch.toUpperCase() : '?';
}

function renderParticipants() {
  const list = $('#participantsList');
  const empty = $('#participantsEmpty');
  const split = splitResult();
  const byId = new Map(split.perParticipant.map((p) => [p.id, p]));
  const items = state.receipt ? state.receipt.items : [];

  list.innerHTML = state.participants
    .map((person) => {
      const p = byId.get(person.id);
      if (!p) return '';
      const isCustom = state.mode === 'custom';
      const expanded = state.expanded === person.id && state.mode === 'byItem';
      const sub =
        state.mode === 'byItem'
          ? `${p.itemCount} item`
          : state.mode === 'equally'
            ? 'bagian rata'
            : 'nominal manual';

      const amountHtml = isCustom
        ? `<input type="text" inputmode="numeric" data-role="custom-amount" data-pid="${esc(person.id)}"
             value="${p.subtotal ? p.subtotal : ''}" placeholder="0" aria-label="Nominal untuk ${esc(person.name)}">`
        : `<span class="cur">Rp</span><span class="amt" data-role="amount">${p.total.toLocaleString('id-ID')}</span>`;

      const checklist = expanded
        ? `<div class="item-checklist" data-role="checklist">
             <p class="checklist-title">Centang item milik ${esc(person.name)}</p>
             ${items
               .map((it) => {
                 const checked = ((state.assignments[it.id] || []).includes(person.id)) ? 'checked' : '';
                 const consumers = (state.assignments[it.id] || []).length;
                 const share =
                   checked && consumers > 1
                     ? `${formatRupiah(Math.round(it.totalPrice / consumers))} / orang`
                     : checked
                       ? formatRupiah(it.totalPrice)
                       : formatRupiah(it.totalPrice);
                 return `<label class="check-item">
                   <input type="checkbox" data-role="item-check" data-item="${esc(it.id)}" data-pid="${esc(person.id)}" ${checked}>
                   <span class="ci-name">${esc(it.name)} <span aria-hidden="true">&middot;</span> ${it.qty}x</span>
                   <span class="ci-share">${share}</span>
                 </label>`;
               })
               .join('')}
           </div>`
        : '';

      return `<div class="participant" data-pid="${esc(person.id)}">
        <div class="participant-row">
          <span class="avatar" aria-hidden="true">${esc(avatarLetter(person.name))}</span>
          <div class="participant-info">
            <button type="button" class="participant-name" data-role="rename" data-pid="${esc(person.id)}"
              aria-label="Ganti nama ${esc(person.name)}">${esc(person.name)}</button>
            <p class="participant-sub" data-role="sub">${esc(sub)}</p>
          </div>
          <div class="amount-box">${amountHtml}</div>
          ${
            state.mode === 'byItem'
              ? `<button type="button" class="row-action expand" data-role="expand" data-pid="${esc(person.id)}"
                   aria-expanded="${expanded ? 'true' : 'false'}" aria-label="Pilih item untuk ${esc(person.name)}">
                   <svg class="chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
                 </button>`
              : ''
          }
          <button type="button" class="row-action" data-role="remove" data-pid="${esc(person.id)}" aria-label="Hapus ${esc(person.name)}">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
        ${checklist}
      </div>`;
    })
    .join('');

  empty.hidden = state.participants.length !== 0;
}

// Update amounts, subtitles, banner, CTA without rebuilding the list,
// so checkbox and input focus survive.
function renderDerived() {
  const split = splitResult();
  const byId = new Map(split.perParticipant.map((p) => [p.id, p]));
  document.querySelectorAll('.participant').forEach((row) => {
    const p = byId.get(row.dataset.pid);
    if (!p) return;
    const amountEl = row.querySelector('[data-role="amount"]');
    if (amountEl) amountEl.textContent = p.total.toLocaleString('id-ID');
    const subEl = row.querySelector('[data-role="sub"]');
    if (subEl) {
      subEl.textContent =
        state.mode === 'byItem'
          ? `${p.itemCount} item`
          : state.mode === 'equally'
            ? 'bagian rata'
            : 'nominal manual';
    }
    row.querySelectorAll('[data-role="item-check"]').forEach((cb) => {
      const consumers = (state.assignments[cb.dataset.item] || []).length;
      const it = state.receipt.items.find((x) => x.id === cb.dataset.item);
      if (!it) return;
      const share =
        cb.checked && consumers > 1
          ? `${formatRupiah(Math.round(it.totalPrice / consumers))} / orang`
          : formatRupiah(it.totalPrice);
      const parent = cb.closest('.check-item');
      if (parent) parent.querySelector('.ci-share').textContent = share;
    });
  });
  renderBanner();
  renderCta();
}

function renderBanner() {
  const banner = $('#validationBanner');
  const split = splitResult();
  const hasPeople = state.participants.length > 0;

  if (!hasPeople) {
    banner.className = 'banner warn';
    banner.innerHTML = `Belum ada peserta.<span class="banner-sub">Tekan + Add Friends untuk menambah siapa saja yang ikut patungan.</span>`;
    return;
  }

  const allocated = formatRupiah(split.allocatedTotal);
  const grand = formatRupiah(split.grandTotal);

  if (state.mode === 'byItem' && split.unassignedItems.length > 0) {
    banner.className = 'banner warn';
    banner.innerHTML = `${split.unassignedItems.length} item belum dibagi ke peserta.<span class="banner-sub">Sisa belum teralokasi: ${formatRupiah(split.unassignedItemTotal)}</span>`;
    return;
  }
  if (split.difference === 0) {
    banner.className = 'banner ok';
    banner.innerHTML = `Total Sesuai Struk.<span class="banner-sub">(${allocated} / ${grand})</span>`;
    return;
  }
  banner.className = 'banner warn';
  banner.innerHTML = `Selisih alokasi: ${formatRupiah(split.difference)}.<span class="banner-sub">(${allocated} / ${grand})</span>`;
}

function renderCta() {
  const btn = $('#shareBtn');
  const split = state.receipt ? splitResult() : null;
  const disabled = !state.receipt || state.participants.length === 0 || (split && split.perParticipant.length === 0);
  btn.disabled = Boolean(disabled);
}

// ---------- modals ----------

let lastFocused = null;

function openModal(id) {
  const backdrop = $(id);
  lastFocused = document.activeElement;
  backdrop.hidden = false;
  const focusable =
    backdrop.querySelector('input:not([type="hidden"]), textarea, select') ||
    backdrop.querySelector('button, [tabindex]:not([tabindex="-1"])');
  if (focusable) focusable.focus();
}

function closeModal(backdrop) {
  backdrop.hidden = true;
  if (lastFocused && document.contains(lastFocused)) {
    lastFocused.focus();
  }
}

document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal(backdrop);
  });
  backdrop.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(backdrop));
  });
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = document.querySelector('.modal-backdrop:not([hidden])');
  if (open) closeModal(open);
});

// ---------- toast ----------

let toastTimer = null;
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2600);
}

// ---------- upload and analysis (PRD F-01, F-02) ----------

function acceptFile(file) {
  if (!file) return;
  if (!ALLOWED_TYPES.includes(file.type)) {
    showToast('Format tidak didukung. Gunakan JPG, PNG, atau WEBP.');
    return;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    showToast('Ukuran gambar melebihi 5 MB. Kompres dulu ya.');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    imageDataUrl = String(reader.result);
    $('#previewImg').src = imageDataUrl;
    $('#previewImg').width = 320; // layout hint only, CSS controls real size
    $('#previewImg').height = 160;
    $('#previewName').textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
    lastError = null;
    $('#errorBox').hidden = true;
    updateUploadButtons();
    updateResetVisibility();
    $('#analyzeBtn').scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  reader.onerror = () => showToast('Gagal membaca file. Coba lagi.');
  reader.readAsDataURL(file);
}

async function analyzeReceipt() {
  if (!imageDataUrl || analyzing) return;
  analyzing = true;
  lastError = null;
  $('#uploadCard').hidden = true;
  $('#errorBox').hidden = true;
  $('#loadingBox').hidden = false;
  updateResetVisibility();

  try {
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUrl: imageDataUrl }),
    });
    if (res.status === 401) {
      analyzing = false;
      $('#loadingBox').hidden = true;
      handleAuthLost();
      return;
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.error || `Server menolak permintaan (kode ${res.status}).`);
    }
    analyzing = false;
    applyReceipt(json.receipt, 'ai');
  } catch (err) {
    analyzing = false;
    lastError = err.message || 'Terjadi kesalahan jaringan. Periksa koneksi lalu coba lagi.';
    $('#loadingBox').hidden = true;
    $('#errorMsg').textContent = lastError;
    $('#errorBox').hidden = false;
    updateResetVisibility();
  }
}

// ---------- edit modal (PRD F-03) ----------

let editDraft = null;
let editGrandDirty = false;

function deepCopyReceipt(receipt) {
  return {
    ...receipt,
    items: receipt.items.map((it) => ({ ...it })),
  };
}

function editComputedTotal() {
  const itemsSum = editDraft.items.reduce((acc, it) => acc + it.totalPrice, 0);
  return itemsSum + editDraft.tax + editDraft.serviceCharge + editDraft.otherFees - editDraft.discount;
}

function renderEditItems() {
  const box = $('#editItems');
  box.innerHTML = editDraft.items
    .map(
      (it, i) => `<div class="edit-item" data-idx="${i}">
        <input type="text" value="${esc(it.name)}" data-field="name" aria-label="Nama item ${i + 1}" placeholder="Nama item">
        <input type="text" inputmode="numeric" value="${it.qty || ''}" data-field="qty" aria-label="Jumlah item ${i + 1}" placeholder="Qty">
        <input type="text" inputmode="numeric" value="${it.totalPrice || ''}" data-field="price" aria-label="Harga item ${i + 1}" placeholder="Harga">
        <button type="button" class="ei-del" data-remove-item="${i}" aria-label="Hapus item ${i + 1}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>`
    )
    .join('');
}

function renderEditTotals() {
  const computed = editComputedTotal();
  $('#editComputed').textContent = `Hasil hitung komponen: ${formatRupiah(computed)}`;
  if (!editGrandDirty) {
    // Grand total mengikuti komponen selama pengguna tidak mengeditnya manual.
    editDraft.grandTotal = computed;
    $('#editGrandTotal').value = computed || '';
    $('#syncTotalBtn').hidden = true;
  } else {
    $('#syncTotalBtn').hidden = computed === editDraft.grandTotal;
  }
}

function openEditModal() {
  if (!state.receipt) return;
  editDraft = deepCopyReceipt(state.receipt);
  editGrandDirty = false;
  $('#feeTax').value = editDraft.tax || '';
  $('#feeService').value = editDraft.serviceCharge || '';
  $('#feeOther').value = editDraft.otherFees || '';
  $('#feeDiscount').value = editDraft.discount || '';
  renderEditItems();
  renderEditTotals();
  openModal('#editModal');
}

function saveEditModal() {
  // editDraft sudah ternormalisasi oleh handler input, dan id item dipertahankan
  // agar assignments lama tetap terhubung.
  const kept = new Set(editDraft.items.map((it) => it.id));
  for (const itemId of Object.keys(state.assignments)) {
    if (!kept.has(itemId)) delete state.assignments[itemId];
  }
  state.receipt = editDraft;
  closeModal($('#editModal'));
  renderAll();
  saveDraft();
  showToast('Rincian struk disimpan.');
}

// ---------- WhatsApp share (PRD F-06) ----------

function currentShareText() {
  const split = splitResult();
  return buildWhatsAppMessage({
    receipt: state.receipt,
    participants: state.participants,
    split,
    paymentInfo: state.paymentInfo,
    mode: state.mode,
    assignments: state.assignments,
  });
}

async function copyShareText() {
  const text = $('#shareText').value;
  let copied = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (!copied) {
    // Fallback for non-secure origins.
    const ta = $('#shareText');
    ta.focus();
    ta.select();
    copied = document.execCommand && document.execCommand('copy');
  }
  showToast(copied ? 'Tersalin. Tempel di WhatsApp!' : 'Gagal menyalin. Salin manual dari kotak teks.');
}

// ---------- auth & riwayat ----------

let currentUser = null;

function renderUserUi() {
  const avatar = $('#userAvatar');
  const label = $('#userBtnLabel');
  const btn = $('#userBtn');
  if (currentUser) {
    avatar.hidden = false;
    avatar.textContent = avatarLetter(currentUser.displayName || currentUser.email);
    label.textContent = currentUser.displayName || currentUser.email.split('@')[0];
    btn.setAttribute('aria-label', `Akun ${label.textContent}, buka riwayat`);
  } else {
    avatar.hidden = true;
    avatar.textContent = '';
    label.textContent = 'Masuk';
    btn.setAttribute('aria-label', 'Masuk atau daftar');
  }
}

async function fetchMe() {
  try {
    const res = await fetch('/api/auth/me');
    currentUser = res.ok ? ((await res.json()).user || null) : null;
  } catch {
    currentUser = null;
  }
  if (currentUser) {
    showApp();
  } else {
    showGate();
  }
}

// ---------- gerbang wajib masuk ----------

let gateMode = 'login';

function showGate() {
  currentUser = null;
  document.body.classList.add('locked');
  $('#authGate').hidden = false;
  setGateMode('login');
  renderUserUi();
}

function showApp() {
  $('#authGate').hidden = true;
  document.body.classList.remove('locked');
  renderUserUi();
}

// Sesi berakhir di tengah pemakaian: kembali ke gerbang.
function handleAuthLost() {
  showGate();
  showToast('Sesi berakhir. Masuk lagi untuk melanjutkan.');
}

function setGateMode(mode) {
  gateMode = mode;
  $('#gateTitle').textContent = mode === 'login' ? 'Masuk' : 'Daftar';
  $('#gateNameField').hidden = mode === 'login';
  $('#gateName').required = mode === 'signup';
  $('#gateSubmit').textContent = mode === 'login' ? 'Masuk' : 'Buat Akun';
  $('#gateToggle').textContent =
    mode === 'login' ? 'Belum punya akun? Daftar' : 'Sudah punya akun? Masuk';
  $('#gatePassword').setAttribute('autocomplete', mode === 'login' ? 'current-password' : 'new-password');
  hideGateError();
}

function showGateError(message) {
  const el = $('#gateError');
  el.textContent = message;
  el.hidden = false;
}

function hideGateError() {
  $('#gateError').hidden = true;
}

async function submitGate(e) {
  e.preventDefault();
  const email = $('#gateEmail').value.trim();
  const password = $('#gatePassword').value;
  if (!email || !password) {
    showGateError('Isi email dan password dulu.');
    return;
  }
  if (gateMode === 'signup' && password.length < 8) {
    showGateError('Password minimal 8 karakter.');
    return;
  }
  const submit = $('#gateSubmit');
  submit.disabled = true;
  try {
    const body = { email, password };
    if (gateMode === 'signup') {
      body.name = $('#gateName').value.trim();
    }
    const res = await fetch(`/api/auth/${gateMode === 'login' ? 'login' : 'signup'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      showGateError(json.error || 'Gagal. Coba lagi.');
      return;
    }
    currentUser = json.user;
    $('#gateForm').reset();
    showApp();
    showToast(`Selamat datang, ${currentUser.displayName || currentUser.email.split('@')[0]}!`);
  } catch {
    showGateError('Koneksi gagal. Periksa jaringan lalu coba lagi.');
  } finally {
    submit.disabled = false;
  }
}

async function saveToHistory() {
  if (!state.receipt) return;
  if (!currentUser) {
    handleAuthLost();
    return;
  }
  const payload = {
    receipt: state.receipt,
    participants: state.participants,
    assignments: state.assignments,
    mode: state.mode,
    customAmounts: state.customAmounts,
    paymentInfo: state.paymentInfo,
  };
  try {
    const res = await fetch('/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchant: (state.receipt.merchantName || '').trim() || 'Patungan',
        totalAmount: state.receipt.grandTotal,
        payload,
      }),
    });
    if (res.status === 401) {
      handleAuthLost();
      return;
    }
    if (!res.ok) throw new Error();
    showToast('Tersimpan ke riwayat.');
  } catch {
    showToast('Gagal menyimpan riwayat. Coba lagi.');
  }
}

function renderHistoryList(items) {
  const list = $('#historyList');
  if (!items || items.length === 0) {
    list.innerHTML =
      '<p class="history-status">Belum ada riwayat. Selesaikan satu sesi lalu tekan Simpan ke Riwayat.</p>';
    return;
  }
  list.innerHTML = items
    .map((it) => {
      const date = new Date(it.createdAt).toLocaleDateString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
      const name = it.merchant || 'Patungan';
      return `<div class="history-item">
        <button type="button" class="history-open" data-load="${esc(it.id)}" aria-label="Buka riwayat ${esc(name)}">
          <span class="hi-merchant">${esc(name)}</span>
          <span class="hi-meta">${esc(date)}</span>
          <span class="hi-total">${formatRupiah(it.totalAmount)}</span>
        </button>
        <button type="button" class="history-del" data-del="${esc(it.id)}" aria-label="Hapus riwayat ${esc(name)}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>`;
    })
    .join('');
}

async function openHistory() {
  if (!currentUser) {
    handleAuthLost();
    return;
  }
  $('#userEmail').textContent = currentUser.email;
  $('#historyList').innerHTML = '<p class="history-status">Memuat riwayat...</p>';
  openModal('#historyModal');
  try {
    const res = await fetch('/api/history');
    if (res.status === 401) {
      closeModal($('#historyModal'));
      handleAuthLost();
      return;
    }
    if (!res.ok) throw new Error();
    const data = await res.json();
    renderHistoryList(data.items);
  } catch {
    $('#historyList').innerHTML =
      '<p class="history-status">Gagal memuat riwayat. Tutup lalu buka lagi.</p>';
  }
}

function applyHistoryPayload(payload) {
  if (!payload || !payload.receipt || !Array.isArray(payload.receipt.items)) return false;
  state = {
    receipt: payload.receipt,
    participants: Array.isArray(payload.participants) ? payload.participants : [],
    assignments: payload.assignments && typeof payload.assignments === 'object' ? payload.assignments : {},
    mode: ['byItem', 'equally', 'custom'].includes(payload.mode) ? payload.mode : 'byItem',
    customAmounts: payload.customAmounts && typeof payload.customAmounts === 'object' ? payload.customAmounts : {},
    paymentInfo: typeof payload.paymentInfo === 'string' ? payload.paymentInfo : '',
    expanded: null,
  };
  imageDataUrl = null;
  showMainUi();
  renderAll();
  saveDraft();
  $('#splitSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
}

async function loadHistoryEntry(id) {
  try {
    const res = await fetch(`/api/history/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error();
    const entry = await res.json();
    if (applyHistoryPayload(entry.payload)) {
      closeModal($('#historyModal'));
      showToast('Riwayat dimuat.');
    } else {
      showToast('Data riwayat tidak valid.');
    }
  } catch {
    showToast('Gagal memuat riwayat. Coba lagi.');
  }
}

async function deleteHistoryEntry(id) {
  try {
    const res = await fetch(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error();
    showToast('Riwayat dihapus.');
    openHistory();
  } catch {
    showToast('Gagal menghapus. Coba lagi.');
  }
}

async function logout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Logout tetap dianggap berhasil di sisi UI walau jaringan gagal.
  }
  closeModal($('#historyModal'));
  showGate();
  showToast('Sudah keluar.');
}

// ---------- event wiring ----------

function wireEvents() {
  // Upload
  const dropzone = $('#dropZone');
  const fileInput = $('#fileInput');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  ['dragover', 'dragenter'].forEach((ev) =>
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach((ev) =>
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    })
  );
  dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) acceptFile(file);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    acceptFile(file);
    fileInput.value = '';
  });
  $('#analyzeBtn').addEventListener('click', analyzeReceipt);
  $('#demoBtn').addEventListener('click', () => applyReceipt(DEMO_RECEIPT, 'demo'));
  $('#retryBtn').addEventListener('click', analyzeReceipt);

  // Top bar
  $('#resetBtn').addEventListener('click', () => openModal('#confirmModal'));
  $('#confirmResetBtn').addEventListener('click', () => {
    closeModal($('#confirmModal'));
    state = {
      receipt: null,
      participants: [],
      assignments: {},
      mode: 'byItem',
      customAmounts: {},
      paymentInfo: '',
      expanded: null,
    };
    imageDataUrl = null;
    lastError = null;
    analyzing = false;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    $('#previewBox').hidden = true;
    $('#previewImg').removeAttribute('src');
    $('#merchantInput').value = '';
    $('#paymentInput').value = '';
    showUploadUi();
    showToast('Struk baru siap.');
  });
  $('#helpBtn').addEventListener('click', () => openModal('#helpModal'));

  // Receipt card
  $('#merchantInput').addEventListener('input', (e) => {
    if (state.receipt) {
      state.receipt.merchantName = e.target.value;
      saveDraftSoon();
    }
  });
  $('#paymentInput').addEventListener('input', (e) => {
    state.paymentInfo = e.target.value;
    saveDraftSoon();
  });
  $('#editReceiptBtn').addEventListener('click', openEditModal);

  // Mode switcher
  $('#modeSwitcher').addEventListener('click', (e) => {
    const pill = e.target.closest('.mode-pill');
    if (!pill || pill.dataset.mode === state.mode) return;
    state.mode = pill.dataset.mode;
    state.expanded = null;
    renderModeSwitcher();
    renderParticipants();
    renderBanner();
    renderCta();
    saveDraftSoon();
  });

  // Add friends
  $('#addFriendBtn').addEventListener('click', () => {
    const form = $('#addFriendForm');
    form.hidden = !form.hidden;
    if (!form.hidden) $('#friendNameInput').focus();
  });
  $('#addFriendForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#friendNameInput');
    const name = input.value.trim();
    if (!name) {
      input.focus();
      return;
    }
    state.participants.push({ id: uid(), name });
    input.value = '';
    input.focus();
    renderParticipants();
    renderBanner();
    renderCta();
    saveDraftSoon();
  });

  // Participants list (event delegation)
  $('#participantsList').addEventListener('click', (e) => {
    const expandBtn = e.target.closest('[data-role="expand"]');
    if (expandBtn) {
      const pid = expandBtn.dataset.pid;
      state.expanded = state.expanded === pid ? null : pid;
      const focusedPid = pid;
      renderParticipants();
      const btnAgain = document.querySelector(`[data-role="expand"][data-pid="${CSS.escape(focusedPid)}"]`);
      if (btnAgain) btnAgain.focus();
      saveDraftSoon();
      return;
    }
    const removeBtn = e.target.closest('[data-role="remove"]');
    if (removeBtn) {
      const pid = removeBtn.dataset.pid;
      state.participants = state.participants.filter((p) => p.id !== pid);
      for (const itemId of Object.keys(state.assignments)) {
        state.assignments[itemId] = state.assignments[itemId].filter((id) => id !== pid);
        if (state.assignments[itemId].length === 0) delete state.assignments[itemId];
      }
      delete state.customAmounts[pid];
      if (state.expanded === pid) state.expanded = null;
      renderParticipants();
      renderBanner();
      renderCta();
      saveDraftSoon();
      return;
    }
    const renameBtn = e.target.closest('[data-role="rename"]');
    if (renameBtn) {
      startRename(renameBtn);
    }
  });

  $('#participantsList').addEventListener('change', (e) => {
    const cb = e.target.closest('[data-role="item-check"]');
    if (!cb) return;
    const { item, pid } = cb.dataset;
    const list = state.assignments[item] || [];
    state.assignments[item] = cb.checked
      ? list.includes(pid)
        ? list
        : [...list, pid]
      : list.filter((id) => id !== pid);
    if (state.assignments[item].length === 0) delete state.assignments[item];
    renderDerived();
    saveDraftSoon();
  });

  $('#participantsList').addEventListener('input', (e) => {
    const amountInput = e.target.closest('[data-role="custom-amount"]');
    if (amountInput) {
      state.customAmounts[amountInput.dataset.pid] = parseNum(amountInput.value);
      renderBanner();
      renderCta();
      saveDraftSoon();
    }
  });

  // CTA
  $('#shareBtn').addEventListener('click', () => {
    if (!state.receipt) return;
    $('#shareText').value = currentShareText();
    openModal('#shareModal');
  });
  $('#copyBtn').addEventListener('click', copyShareText);

  // Auth & riwayat
  $('#userBtn').addEventListener('click', openHistory);
  $('#gateForm').addEventListener('submit', submitGate);
  $('#gateToggle').addEventListener('click', () => {
    setGateMode(gateMode === 'login' ? 'signup' : 'login');
  });
  $('#saveBtn').addEventListener('click', saveToHistory);
  $('#logoutBtn').addEventListener('click', logout);
  $('#historyList').addEventListener('click', (e) => {
    const load = e.target.closest('[data-load]');
    if (load) {
      loadHistoryEntry(load.dataset.load);
      return;
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      deleteHistoryEntry(del.dataset.del);
    }
  });

  // Edit modal inputs
  $('#editItems').addEventListener('input', (e) => {
    const row = e.target.closest('.edit-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const item = editDraft.items[idx];
    if (!item) return;
    const field = e.target.dataset.field;
    if (field === 'name') item.name = e.target.value;
    if (field === 'qty') item.qty = Math.max(1, parseNum(e.target.value) || 1);
    if (field === 'price') item.totalPrice = parseNum(e.target.value);
    renderEditTotals();
  });
  $('#editItems').addEventListener('click', (e) => {
    const del = e.target.closest('[data-remove-item]');
    if (!del) return;
    editDraft.items.splice(Number(del.dataset.removeItem), 1);
    renderEditItems();
    renderEditTotals();
  });
  $('#addItemBtn').addEventListener('click', () => {
    editDraft.items.push({ id: uid(), name: '', qty: 1, totalPrice: 0 });
    renderEditItems();
    renderEditTotals();
    const rows = document.querySelectorAll('.edit-item');
    const last = rows[rows.length - 1];
    if (last) last.querySelector('input[data-field="name"]').focus();
  });
  [
    ['feeTax', 'tax'],
    ['feeService', 'serviceCharge'],
    ['feeOther', 'otherFees'],
    ['feeDiscount', 'discount'],
  ].forEach(([elId, key]) => {
    $(`#${elId}`).addEventListener('input', (e) => {
      editDraft[key] = parseNum(e.target.value);
      renderEditTotals();
    });
  });
  $('#editGrandTotal').addEventListener('input', (e) => {
    editGrandDirty = true;
    editDraft.grandTotal = parseNum(e.target.value);
    renderEditTotals();
  });
  $('#syncTotalBtn').addEventListener('click', () => {
    editGrandDirty = false;
    editDraft.grandTotal = editComputedTotal();
    renderEditTotals();
  });
  $('#saveReceiptBtn').addEventListener('click', saveEditModal);
}

function startRename(button) {
  const pid = button.dataset.pid;
  const person = state.participants.find((p) => p.id === pid);
  if (!person) return;
  const info = button.parentElement;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'participant-name-input';
  input.value = person.name;
  input.maxLength = 30;
  input.setAttribute('aria-label', `Nama peserta (sebelumnya ${person.name})`);
  button.hidden = true;
  info.insertBefore(input, button);
  input.focus();
  input.select();
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (next) person.name = next;
    renderParticipants();
    saveDraftSoon();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    }
    if (e.key === 'Escape') {
      done = true;
      renderParticipants();
    }
  });
  input.addEventListener('blur', commit);
}

// ---------- init ----------

function init() {
  loadDraft();
  if (state.receipt) {
    showMainUi();
    renderAll();
  } else {
    showUploadUi();
  }
  wireEvents();
  fetchMe();
}

init();
