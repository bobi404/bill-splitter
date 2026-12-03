import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocateInteger, computeSplit, formatRupiah, buildWhatsAppMessage } from '../shared/calc.js';

function makeReceipt(overrides = {}) {
  return {
    merchantName: 'Warung Test',
    items: [],
    tax: 0,
    serviceCharge: 0,
    otherFees: 0,
    discount: 0,
    grandTotal: 0,
    ...overrides,
  };
}

function makeState({ receipt, names, assignmentNames, mode = 'byItem', customAmounts = {} }) {
  const participants = names.map((name, i) => ({ id: `p${i}`, name }));
  const assignments = {};
  if (assignmentNames) {
    // assignmentNames: { [itemIndex]: [name, ...] }
    for (const [idx, list] of Object.entries(assignmentNames)) {
      assignments[receipt.items[idx].id] = list.map(
        (name) => participants.find((p) => p.name === name).id
      );
    }
  }
  return { receipt, participants, assignments, mode, customAmounts };
}

test('allocateInteger splits exactly with largest remainder', () => {
  assert.deepEqual(allocateInteger(10000, [1, 1, 1]), [3334, 3333, 3333]);
  assert.deepEqual(allocateInteger(30000, [1, 1, 1]), [10000, 10000, 10000]);
  assert.deepEqual(allocateInteger(100, [1, 3]), [25, 75]);
  assert.deepEqual(allocateInteger(0, [1, 2]), [0, 0]);
});

test('allocateInteger handles negative totals', () => {
  const result = allocateInteger(-10000, [1, 1, 1]);
  assert.equal(result.reduce((a, b) => a + b, 0), -10000);
  // Largest remainder (Hamilton): leftover units go to the first indices,
  // so the single -3334 lands last. Spread is fair either way (max diff 1).
  assert.deepEqual(result, [-3333, -3333, -3334]);
});

test('allocateInteger proportional weights sums exactly', () => {
  const result = allocateInteger(25000, [40000, 60000]);
  assert.equal(result.reduce((a, b) => a + b, 0), 25000);
  assert.deepEqual(result, [10000, 15000]);
});

test('byItem: shared item splits equally among participants (PRD 6.1)', () => {
  const receipt = makeReceipt({
    items: [{ id: 'i1', name: 'Ayam Bakar', qty: 1, totalPrice: 30000 }],
    grandTotal: 30000,
  });
  const split = computeSplit(
    makeState({ receipt, names: ['A', 'B', 'C'], assignmentNames: { 0: ['A', 'B', 'C'] } })
  );
  assert.deepEqual(split.perParticipant.map((p) => p.total), [10000, 10000, 10000]);
  assert.equal(split.balanced, true);
  assert.equal(split.difference, 0);
});

test('byItem: remainder of shared item lands on first assignee, sum exact', () => {
  const receipt = makeReceipt({
    items: [{ id: 'i1', name: 'Cemilan', qty: 1, totalPrice: 10000 }],
    grandTotal: 10000,
  });
  const split = computeSplit(
    makeState({ receipt, names: ['A', 'B', 'C'], assignmentNames: { 0: ['A', 'B', 'C'] } })
  );
  assert.deepEqual(split.perParticipant.map((p) => p.total), [3334, 3333, 3333]);
});

test('byItem: proportional tax, service, ongkir, discount (PRD 6.1 formula)', () => {
  const receipt = makeReceipt({
    items: [
      { id: 'i1', name: 'Makan A', qty: 1, totalPrice: 40000 },
      { id: 'i2', name: 'Makan B', qty: 1, totalPrice: 60000 },
    ],
    tax: 10000,
    serviceCharge: 5000,
    otherFees: 15000,
    discount: 5000,
    grandTotal: 125000,
  });
  const split = computeSplit(
    makeState({
      receipt,
      names: ['A', 'B'],
      assignmentNames: { 0: ['A'], 1: ['B'] },
    })
  );
  // Net adjustment: 10000 + 5000 + 15000 - 5000 = 25000, ratio 40/60.
  assert.deepEqual(split.perParticipant.map((p) => p.total), [50000, 75000]);
  assert.equal(split.allocatedTotal, 125000);
  assert.equal(split.grandTotal, 125000);
  assert.equal(split.balanced, true);
});

test('byItem: negative net adjustment (discount dominates) distributed proportionally', () => {
  const receipt = makeReceipt({
    items: [
      { id: 'i1', name: 'A', qty: 1, totalPrice: 50000 },
      { id: 'i2', name: 'B', qty: 1, totalPrice: 50000 },
    ],
    discount: 30000,
    grandTotal: 70000,
  });
  const split = computeSplit(
    makeState({ receipt, names: ['A', 'B'], assignmentNames: { 0: ['A'], 1: ['B'] } })
  );
  assert.deepEqual(split.perParticipant.map((p) => p.total), [35000, 35000]);
  assert.equal(split.balanced, true);
});

test('byItem: unassigned item shows in unallocated totals', () => {
  const receipt = makeReceipt({
    items: [
      { id: 'i1', name: 'A', qty: 1, totalPrice: 20000 },
      { id: 'i2', name: 'B', qty: 1, totalPrice: 30000 },
    ],
    tax: 5000,
    grandTotal: 55000,
  });
  const split = computeSplit(
    makeState({ receipt, names: ['A', 'B'], assignmentNames: { 0: ['A'] } })
  );
  assert.deepEqual(split.unassignedItems, ['i2']);
  assert.equal(split.unassignedItemTotal, 30000);
  assert.equal(split.balanced, false);
  // Allocated: 20000 + proportional 5000 = 25000, difference -30000...
  // Actually: subtotal A = 20000, subtotal sum = 20000, netAdj = 5000,
  // adjustment = 5000, allocated = 25000, difference = 25000 - 55000 = -30000.
  assert.equal(split.allocatedTotal, 25000);
  assert.equal(split.difference, -30000);
});

test('byItem: assignment to deleted participant is ignored', () => {
  const receipt = makeReceipt({
    items: [{ id: 'i1', name: 'A', qty: 1, totalPrice: 10000 }],
    grandTotal: 10000,
  });
  const state = makeState({ receipt, names: ['A'], assignmentNames: { 0: ['A'] } });
  // Simulate stale assignment pointing at a removed id.
  state.assignments[receipt.items[0].id] = ['p0', 'ghost'];
  const split = computeSplit(state);
  assert.deepEqual(split.perParticipant.map((p) => p.total), [10000]);
  assert.equal(split.balanced, true);
});

test('equally: grand total divided equally with exact sum', () => {
  const receipt = makeReceipt({ grandTotal: 100000 });
  const split = computeSplit(
    makeState({ receipt, names: ['A', 'B', 'C'], mode: 'equally' })
  );
  assert.deepEqual(split.perParticipant.map((p) => p.total), [33334, 33333, 33333]);
  assert.equal(split.allocatedTotal, 100000);
  assert.equal(split.balanced, true);
});

test('custom: difference reflects manual amounts', () => {
  const receipt = makeReceipt({ grandTotal: 50000 });
  const split = computeSplit(
    makeState({ receipt, names: ['A', 'B'], mode: 'custom', customAmounts: { p0: 30000, p1: 15000 } })
  );
  assert.equal(split.allocatedTotal, 45000);
  assert.equal(split.difference, -5000);
  assert.equal(split.balanced, false);
});

test('no participants: unbalanced, no crash', () => {
  const receipt = makeReceipt({ grandTotal: 50000 });
  const split = computeSplit({ receipt, participants: [], assignments: {}, mode: 'byItem' });
  assert.equal(split.perParticipant.length, 0);
  assert.equal(split.balanced, false);
});

test('formatRupiah uses id-ID separators and handles negatives', () => {
  assert.equal(formatRupiah(150000), 'Rp150.000');
  assert.equal(formatRupiah(0), 'Rp0');
  assert.equal(formatRupiah(-9500), '-Rp9.500');
  assert.equal(formatRupiah(1234567), 'Rp1.234.567');
});

test('WhatsApp message matches PRD 6.2 shape and has no em dash', () => {
  const receipt = makeReceipt({
    merchantName: 'RM Sederhana',
    items: [
      { id: 'i1', name: 'Nasi Goreng Spesial', qty: 1, totalPrice: 35000 },
      { id: 'i2', name: 'Es Teh Manis', qty: 1, totalPrice: 8000 },
    ],
    tax: 5000,
    otherFees: 4500,
    grandTotal: 52500,
  });
  const state = makeState({
    receipt,
    names: ['Abby'],
    assignmentNames: { 0: ['Abby'], 1: ['Abby'] },
  });
  const split = computeSplit(state);
  const text = buildWhatsAppMessage({
    receipt,
    participants: state.participants,
    split,
    paymentInfo: 'BCA 1234567890 a.n. Abby',
    mode: 'byItem',
    assignments: state.assignments,
  });
  assert.ok(text.includes('*Rincian Patungan - RM Sederhana*'));
  assert.ok(text.includes('Total Struk: Rp52.500'));
  assert.ok(text.includes('1. *Abby*: Rp52.500'));
  assert.ok(text.includes('- Nasi Goreng Spesial (Rp35.000)'));
  assert.ok(text.includes('Pajak/Ongkir/Diskon: +Rp9.500'));
  assert.ok(text.includes('Transfer ke: BCA 1234567890 a.n. Abby'));
  assert.ok(!text.includes('—'), 'WhatsApp text must not contain an em dash');
});

test('WhatsApp message marks shared items with per-person share', () => {
  const receipt = makeReceipt({
    merchantName: 'Kafe',
    items: [{ id: 'i1', name: 'Pizza', qty: 1, totalPrice: 90000 }],
    grandTotal: 90000,
  });
  const state = makeState({
    receipt,
    names: ['A', 'B'],
    assignmentNames: { 0: ['A', 'B'] },
  });
  const split = computeSplit(state);
  const text = buildWhatsAppMessage({
    receipt,
    participants: state.participants,
    split,
    paymentInfo: '',
    mode: 'byItem',
    assignments: state.assignments,
  });
  assert.ok(text.includes('- Pizza (dibagi 2: Rp45.000)'));
});
