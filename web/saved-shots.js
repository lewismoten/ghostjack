// The bridge stores at most nine named positions. Older saved positions can
// omit crop. Validate the complete list before exposing any slot for editing.
export const MAX_SHOTS = 9;

export function cleanShotName(name) {
  return String(name ?? '')
    .replace(/[^\p{L}\p{N} .,'&()-]/gu, '')
    .trim()
    .slice(0, 24);
}

// Match the bridge's crop parser, including its boundary tolerance.
export function parseCrop(c) {
  if (!Array.isArray(c) || c.length !== 4) return null;
  const n = c.map(Number);
  if (!n.every(Number.isFinite)) return null;
  const [x, y, w, h] = n.map((v) => Math.max(0, Math.min(1, v)));
  return w >= 0.02 && h >= 0.02 && x + w <= 1.001 && y + h <= 1.001
    ? [x, y, w, h]
    : null;
}

export function validSavedShots(list) {
  const within = (n, limit) => Number.isFinite(n) && Math.abs(n) <= limit;
  return (
    Array.isArray(list) &&
    list.length <= MAX_SHOTS &&
    list.every(
      (s) =>
        s === null ||
        (typeof s?.name === 'string' &&
          s.name.length <= 24 &&
          cleanShotName(s.name).length > 0 &&
          within(s.pan, 10000) &&
          within(s.tilt, 10000) &&
          (s.crop == null ||
            (Array.isArray(s.crop) &&
              s.crop.length === 4 &&
              s.crop.every((v) => within(v, 1) && v >= 0) &&
              !!parseCrop(s.crop)))),
    )
  );
}
