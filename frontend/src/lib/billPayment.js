export function validMoney(value) {
  return /^\d+(?:\.\d{1,2})?$/.test(String(value)) && Math.round(Number(value) * 100) <= 2 ** 52;
}

export function remainingPayable(outstanding, amount) {
  if (!Number.isFinite(outstanding) || !validMoney(amount)) return null;
  const due = Math.round(outstanding * 100);
  const paid = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(due) || due < paid || paid <= 0) return null;
  return (due - paid) / 100;
}
