// Only an existing, explicitly marked extension slot can be international.
// It is a presentation group, not an additional target or a change in probe mode.
export const EXTRA_SLOTS = ['node_1', 'node_2', 'node_3', 'node_4'];

export function internationalSlots(value) {
  return Array.isArray(value) ? EXTRA_SLOTS.filter(key => value.includes(key)) : [];
}

export function normalizeReportTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
    ? value : '09:00';
}

export function counterBytes(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export const RESOURCE_ALERT_SHORT_WINDOW = 3;
export const RESOURCE_ALERT_DEFAULT_WINDOW = 5;
export const RESOURCE_ALERT_WINDOWS = Object.freeze([RESOURCE_ALERT_SHORT_WINDOW, 5, 6, 7, 8, 9, 10]);
