// Pure calculation engine for Smart Bill Splitter.
// All money values are integers (rupiah). No DOM, no side effects, safe to
// import from both the browser (module script) and node --test.

// Split `total` across `weights` proportionally using the largest remainder
// method. The returned integers always sum to exactly `total`.
// weights must be non-negative and at least one must be positive.
export function allocateInteger(total, weights) {
  const n = weights.length;
  if (n === 0) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    // Equal split when there is no meaningful weight.
    const base = Math.floor(total / n);
    let remainder = total - base * n;
    return Array.from({ length: n }, (_, i) => {
      if (remainder > 0) {
        remainder -= 1;
        return base + 1;
      }
      return base;
    });
  }
  const exact = weights.map((w) => (total * w) / sum);
  const result = exact.map((v) => Math.floor(v));
  let leftover = total - result.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (leftover <= 0) break;
    result[i] += 1;
    leftover -= 1;
  }
  return result;
}

// Compute the split for one mode. Input is the app state subset:
// {
//   receipt: { items: [{id, totalPrice}], tax, serviceCharge, otherFees, discount, grandTotal },
//   participants: [{id}],
//   assignments: { [itemId]: [participantId, ...] },
//   mode: 'byItem' | 'equally' | 'custom',
//   customAmounts: { [participantId]: number },
// }
export function computeSplit({ receipt, participants, assignments, mode, customAmounts }) {
  const items = (receipt && receipt.items) || [];
  const people = participants || [];
  const itemsSum = items.reduce((acc, it) => acc + (Number(it.totalPrice) || 0), 0);
  const grandTotal = receipt ? Math.round(Number(receipt.grandTotal) || 0) : 0;

  const result = {
    perParticipant: [],
    itemsSum,
    grandTotal,
    netAdjustment: 0,
    allocatedTotal: 0,
    difference: 0,
    unassignedItems: [],
    unassignedItemTotal: 0,
    balanced: false,
  };

  if (!receipt || people.length === 0) {
    result.difference = result.allocatedTotal - grandTotal;
    result.balanced = false;
    return result;
  }

  const ids = people.map((p) => p.id);

  if (mode === 'equally') {
    const shares = allocateInteger(grandTotal, ids.map(() => 1));
    result.perParticipant = ids.map((id, i) => ({
      id,
      subtotal: shares[i],
      adjustment: 0,
      total: shares[i],
      itemShares: {},
      itemCount: null,
    }));
    result.netAdjustment = grandTotal - itemsSum;
    result.allocatedTotal = grandTotal;
    result.difference = 0;
    result.balanced = true;
    return result;
  }

  if (mode === 'custom') {
    result.perParticipant = ids.map((id) => {
      const amount = Math.round(Number(customAmounts && customAmounts[id]) || 0);
      return { id, subtotal: amount, adjustment: 0, total: amount, itemShares: {}, itemCount: null };
    });
    result.allocatedTotal = result.perParticipant.reduce((acc, p) => acc + p.total, 0);
    result.difference = result.allocatedTotal - grandTotal;
    result.balanced = result.difference === 0;
    return result;
  }

  // Mode: byItem
  const assign = assignments || {};
  const assignees = new Map(); // itemId -> [participantId]
  for (const it of items) {
    const list = (assign[it.id] || []).filter((pid) => ids.includes(pid));
    assignees.set(it.id, list);
    if (list.length === 0) {
      result.unassignedItems.push(it.id);
      result.unassignedItemTotal += Number(it.totalPrice) || 0;
    }
  }

  // Per item even split with exact rounding, then per participant subtotal.
  const subtotals = new Map(ids.map((id) => [id, 0]));
  const itemShares = new Map(ids.map((id) => [id, {}]));
  for (const it of items) {
    const list = assignees.get(it.id);
    if (list.length === 0) continue;
    const shares = allocateInteger(Math.round(Number(it.totalPrice) || 0), list.map(() => 1));
    list.forEach((pid, i) => {
      subtotals.set(pid, subtotals.get(pid) + shares[i]);
      itemShares.get(pid)[it.id] = shares[i];
    });
  }

  const netAdjustment =
    Math.round(Number(receipt.tax) || 0) +
    Math.round(Number(receipt.serviceCharge) || 0) +
    Math.round(Number(receipt.otherFees) || 0) -
    Math.round(Number(receipt.discount) || 0);
  result.netAdjustment = netAdjustment;

  const subtotalSum = ids.reduce((acc, id) => acc + subtotals.get(id), 0);
  const adjustments = subtotalSum > 0
    ? allocateInteger(netAdjustment, ids.map((id) => subtotals.get(id)))
    : ids.map(() => 0);

  result.perParticipant = ids.map((id, i) => {
    const count = items.filter((it) => assignees.get(it.id).includes(id)).length;
    return {
      id,
      subtotal: subtotals.get(id),
      adjustment: adjustments[i],
      total: subtotals.get(id) + adjustments[i],
      itemShares: itemShares.get(id),
      itemCount: count,
    };
  });
  result.allocatedTotal = result.perParticipant.reduce((acc, p) => acc + p.total, 0);
  result.difference = result.allocatedTotal - grandTotal;
  result.balanced =
    result.difference === 0 && result.unassignedItems.length === 0;
  return result;
}

// Format rupiah: "Rp150.000". Negative values keep a leading minus sign.
export function formatRupiah(value) {
  const n = Math.round(Number(value) || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}Rp${Math.abs(n).toLocaleString('id-ID')}`;
}

// Build the WhatsApp share text per PRD 6.2. Pure: returns a string.
export function buildWhatsAppMessage({ receipt, participants, split, paymentInfo, mode, assignments }) {
  const merchant = (receipt && receipt.merchantName && receipt.merchantName.trim()) || 'Patungan';
  const lines = [];
  lines.push(`*Rincian Patungan - ${merchant}*`);
  lines.push(`Total Struk: ${formatRupiah(split.grandTotal)}`);
  lines.push('');

  const nameById = new Map((participants || []).map((p) => [p.id, p.name]));

  split.perParticipant.forEach((p, i) => {
    const name = nameById.get(p.id) || 'Peserta';
    lines.push(`${i + 1}. *${name}*: ${formatRupiah(p.total)}`);
    if (mode === 'byItem' && receipt) {
      for (const it of receipt.items) {
        const share = p.itemShares[it.id];
        if (share === undefined) continue;
        const consumers = ((assignments && assignments[it.id]) || []).length;
        if (consumers > 1) {
          lines.push(`   - ${it.name} (dibagi ${consumers}: ${formatRupiah(share)})`);
        } else {
          lines.push(`   - ${it.name} (${formatRupiah(it.totalPrice)})`);
        }
      }
      if (p.adjustment !== 0) {
        lines.push(`   - Pajak/Ongkir/Diskon: ${p.adjustment >= 0 ? '+' : ''}${formatRupiah(p.adjustment)}`);
      }
    }
  });

  const payment = (paymentInfo || '').trim();
  if (payment) {
    lines.push('');
    lines.push(`Transfer ke: ${payment}`);
  }
  return lines.join('\n');
}
