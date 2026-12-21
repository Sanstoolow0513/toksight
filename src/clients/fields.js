// Empty and missing usage are normal. A present but malformed record must
// be reported before a zero check, arithmetic or per-message deduplication
// can hide it (or let it displace a valid observation).
export function usageObject(value, onInvalid) {
  if (value == null) return false;
  if (typeof value === 'object' && !Array.isArray(value)) return true;
  onInvalid?.();
  return false;
}

export function validTokenCounts(...values) {
  return values.every(n => Number.isSafeInteger(n) && n >= 0);
}
