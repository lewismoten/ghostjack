// Offline Find limits regression. The frames are already grayscale, so the
// module's two scratch canvases only need to exist during import.
import assert from 'node:assert/strict';

globalThis.document = { createElement: () => ({ getContext: () => null }) };
const { findLimits, imageShift } = await import('../web/limits.js');

const width = 160;
function texture(period, offset = 0) {
  return Uint8Array.from({ length: width * 90 }, (_, i) => {
    const x = ((i % width) + offset) % period;
    const y = Math.floor(i / width);
    return (37 * x + 61 * y + 3 * x * y) % 256;
  });
}

// Identical frames match perfectly at zero and at every multiple of 16 px.
const wall = new Uint8Array(32 * 18);
wall.hi = texture(16);
const steps = [];
const range = await findLimits({
  grab: () => wall,
  send: (axis, dir) => steps.push([axis, dir]),
  wait() {},
  progress() {},
  line() {},
  cancelled: () => false,
});
// Each walk allows two backlash steps, then confirms the wall with three.
assert.equal(steps.length, 10);
assert.deepEqual(steps.slice(0, 5), Array(5).fill(['pan', -1]));
assert.deepEqual(steps.slice(5), Array(5).fill(['pan', 1]));
assert.equal(range, null);
assert.deepEqual(imageShift(wall.hi, wall.hi, 'pan'), { sx: 0, sy: 0 });

// A longer period leaves a unique best match for a real eight-pixel shift.
const movement = imageShift(texture(256), texture(256, 8), 'pan');
assert.ok(movement && Math.abs(movement.sx * width - 8) < 0.5);
console.log('PASS Q1016: a repeating wall stops each walk after five steps');
