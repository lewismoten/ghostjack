// Strip scan: a panorama from thin slices (a slit-scan). The camera turns a little at a time; from each
// picture only a thin vertical strip from the middle is kept (the middle is the least bent by the lens), and
// the strips go side by side. Where each strip goes comes from the pictures: the sideways shift between two
// consecutive pictures is measured (coarse on 160 x 90 with limits.js imageShift, then refined at full size
// on the central band) and the strips' x positions are the sums of those shifts, so uneven steps still line
// up. Nothing here trusts the camera's own idea of where it points. The strip panorama stays in memory.
// What it cannot see: a blank wall (no shift to measure), moving things, and a camera whose first steps after
// a turn-around move nothing (backlash), which is why a wall is only called after 3 still measurements.
import * as lim from './limits.js';

export const STRIP_WAIT_MS = 1100; // after each small step (the bridge allows one move a second)
export const MAX_UNITS = 1500; // most pan units in one row
export const FEATHER = 6; // px blended at each strip's left edge (rows: at a row's top edge)
const VRANGE = 4; // px (at 640 x 360) searched up or down when a picture's shift is measured
const VDRIFT = 12; // most px a row's slices may drift up or down from the first picture
// each step lets the drift fade a little (5 percent) so small measuring biases cannot add up to a slope
const VLEAK = 0.95;
const PAD = VDRIFT + 2; // spare px above and below a row's canvas for that drift
const GAIN_MIN = 0.85; // brightness matching stays gentle: the most a slice is changed
const GAIN_MAX = 1.15;
const GAIN_W = [0.5, 0.3, 0.2]; // weights of the latest, previous and one before for smoothing
const STILL_PX_PER_640 = 1; // under this many px (at 640 wide) a measured shift counts as still
const WALL_STILLS = 3; // consecutive still measurements that mean a wall
const CLIMB = 0.65; // of the picture height from one row to the next (about a third overlaps)
const THROWAWAY = 2; // steps taken in the scan direction before the first picture of a row

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cvA = document.createElement('canvas');
const cxA = cvA.getContext('2d', { willReadFrequently: true });
// A picture's grays at three sizes (32 x 18, 160 x 90 and full) plus the bitmap itself for cutting strips.
export function analyze(bmp) {
  const w = bmp.width,
    h = bmp.height;
  if (cvA.width !== w || cvA.height !== h) {
    cvA.width = w;
    cvA.height = h;
  }
  cxA.drawImage(bmp, 0, 0);
  const d = cxA.getImageData(0, 0, w, h).data,
    full = new Uint8Array(w * h);
  for (let i = 0; i < full.length; i++)
    full[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return {
    bmp,
    w,
    h,
    full,
    small: lim.gray(bmp),
    hi: lim.grayHi(bmp),
  };
}

// Refine a shift at full size: try offsets within (rx, ry) of the estimate (ex, ey), mean absolute
// difference over the overlap restricted to a central band (band 'x': the middle 60 percent of the rows,
// 'y': the middle 60 percent of the columns). Same sign convention as imageShift: a (previous) at x pairs
// with b (new) at x - dx. Returns { sx, sy } with a sub-pixel step along each axis.
// A flat score curve leaves that axis at its estimate: an unsupported vertical correction must not
// discard a measured pan or accumulate into a bend in a level row.
export function refine(a, b, w, h, ex, ey, rx, ry, band) {
  const cx0 = Math.round(ex),
    cy0 = Math.round(ey),
    at = new Map();
  let best = Infinity,
    bx = cx0,
    by = cy0;
  for (let dy = cy0 - ry; dy <= cy0 + ry; dy++)
    for (let dx = cx0 - rx; dx <= cx0 + rx; dx++) {
      let x0 = Math.max(0, dx),
        x1 = Math.min(w, w + dx),
        y0 = Math.max(0, dy),
        y1 = Math.min(h, h + dy);
      if (band === 'x') {
        y0 = Math.max(y0, Math.round(h * 0.2));
        y1 = Math.min(y1, Math.round(h * 0.8));
      } else {
        x0 = Math.max(x0, Math.round(w * 0.2));
        x1 = Math.min(x1, Math.round(w * 0.8));
      }
      if (x1 - x0 < 8 || y1 - y0 < 8) continue;
      let sum = 0,
        n = 0;
      for (let y = y0; y < y1; y += 2) {
        const ra = y * w,
          rb = (y - dy) * w - dx;
        for (let x = x0; x < x1; x += 2) {
          sum += Math.abs(a[ra + x] - b[rb + x]);
          n++;
        }
      }
      const sc = sum / n;
      at.set(dy * 100000 + dx, sc);
      if (sc < best) {
        best = sc;
        bx = dx;
        by = dy;
      }
    }
  const sub = (m, c, p) => {
    const d = m - 2 * c + p;
    return d > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (m - p)) / d)) : 0;
  };
  const g = (x, y) => at.get(y * 100000 + x) ?? best;
  const axis = (value, center, radius, score) => {
    let worst = best;
    for (let i = center - radius; i <= center + radius; i++)
      worst = Math.max(worst, score(i));
    if (worst - best <= 1e-6) return center;
    return value + sub(score(value - 1), best, score(value + 1));
  };
  return {
    sx: axis(bx, cx0, rx, (x) => g(x, by)),
    sy: axis(by, cy0, ry, (y) => g(bx, y)),
    score: best,
  };
}

// Align adjacent anchors, falling back to a calibrated signed tilt displacement
// when the pictures do not provide a convincing match.
export function alignRows(ref, g, expectedY) {
  const k = g.w / 640;
  const r = refine(
    ref.full,
    g.full,
    g.w,
    g.h,
    0,
    expectedY,
    Math.round(10 * k),
    8,
    'y',
  );
  const difference = lim.diff(ref.hi, g.hi);
  if (
    Math.abs(r.sy - expectedY) > 7.5 ||
    r.score > Math.max(4, difference * 0.8)
  )
    return { sx: 0, sy: expectedY, guess: true };
  return { sx: r.sx, sy: r.sy };
}

// Brightness of `cur` against `prev` over their overlap (the central band, shifted by dx, dy): the factor that
// makes cur's mean match prev's, 1 when there is too little to compare.
export function overlapGain(prev, cur, dx, dy) {
  const { w, h } = prev,
    a = prev.full,
    b = cur.full,
    sx = Math.round(dx),
    sy = Math.round(dy),
    x0 = Math.max(0, sx),
    x1 = Math.min(w, w + sx),
    y0 = Math.max(Math.round(h * 0.2), sy),
    y1 = Math.min(Math.round(h * 0.8), h + sy);
  if (x1 - x0 < 8 || y1 - y0 < 8) return 1;
  let sa = 0,
    sb = 0;
  for (let y = y0; y < y1; y += 2)
    for (let x = x0; x < x1; x += 2) {
      sa += a[y * w + x];
      sb += b[(y - sy) * w + x - sx];
    }
  return sb > 0 && sa > 0 ? sa / sb : 1;
}
// Weighted mean of the latest gains (newest first), so one odd picture does not show as a stripe.
function smooth(gains) {
  let s = 0,
    t = 0;
  gains.forEach((g, i) => {
    s += g * GAIN_W[i];
    t += GAIN_W[i];
  });
  return s / t;
}

const mk = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};
// A row: one long image that strips are appended to; its canvas doubles when it runs out.
function newRow(h) {
  const c = mk(2048, h + 2 * PAD);
  return {
    c,
    g: c.getContext('2d'),
    h,
    width: 0,
    origin: null, // where canvas x = 0 sits, relative to the first picture's center
    ox: 0, // canvas x = 0 in the panorama
    oy: 0, // the picture's top in the panorama (canvas y = PAD is the picture's top)
    pad: PAD,
    strips: [], // { x, w, step, srcX }
    firstGray: null,
  };
}
function room(row, width) {
  if (width <= row.c.width) return;
  const n = mk(Math.max(width, row.c.width * 2), row.h + 2 * PAD);
  n.getContext('2d').drawImage(row.c, 0, 0);
  row.c = n;
  row.g = n.getContext('2d');
}
// Cut the strip of `pic` (center at Xc) covering row positions B0 to B1 (relative to the first center).
// vy: px the slice sits lower than the first picture's (drift); gain: brightness factor for it.
function cut(row, pic, Xc, B0, B1, step, vy = 0, gain = 1) {
  const d0 = Math.round(B0 - row.origin),
    d1 = Math.round(B1 - row.origin),
    w = d1 - d0;
  if (w <= 0 || !pic.bmp) return;
  const s0 = Math.round(pic.w / 2 + (B0 - Xc)),
    f = d0 > 0 && s0 >= FEATHER ? FEATHER : 0,
    sw = Math.min(w + f, pic.w - (s0 - f));
  if (sw <= 0 || s0 - f < 0) return;
  const t = mk(sw, pic.h),
    tg = t.getContext('2d', { willReadFrequently: true });
  tg.drawImage(pic.bmp, s0 - f, 0, sw, pic.h, 0, 0, sw, pic.h);
  if (f || gain !== 1) {
    const e = tg.getImageData(0, 0, sw, pic.h);
    if (gain !== 1)
      for (let i = 0; i < e.data.length; i += 4)
        for (let k = 0; k < 3; k++)
          e.data[i + k] = Math.min(255, e.data[i + k] * gain);
    for (let y = 0; y < pic.h; y++)
      for (let x = 0; x < f; x++)
        e.data[(y * sw + x) * 4 + 3] = ((x + 0.5) / (f + 1)) * 255;
    tg.putImageData(e, 0, 0);
  }
  room(row, d1);
  row.g.drawImage(t, d0 - f, PAD + Math.round(vy));
  row.width = Math.max(row.width, d1);
  row.strips.push({ x: d0, w, step, srcX: s0 });
}

// The rows as one picture: sorted top to bottom, each row kept from the middle of its overlap with the
// neighbors, with a few rows of blend at each seam. Returns a canvas, or null with nothing yet.
export function compose(rows) {
  const rs = rows.filter((r) => r.width > 0).sort((a, b) => a.oy - b.oy);
  if (!rs.length) return null;
  const minX = Math.min(...rs.map((r) => r.ox)),
    minY = rs[0].oy;
  // Use the same rounded destination bounds for cuts and draws. A short
  // or offset row is a neighbor only in the columns it actually covers.
  const placed = rs.map((r) => ({
    row: r,
    left: Math.round(r.ox - minX),
    top: Math.round(r.oy - minY),
  }));
  const out = mk(
    Math.max(...placed.map(({ row, left }) => left + row.width)),
    Math.max(...placed.map(({ row, top }) => top + row.h)),
  );
  const g = out.getContext('2d');
  const edges = [
    ...new Set(placed.flatMap(({ row, left }) => [left, left + row.width])),
  ].sort((a, b) => a - b);
  for (let k = 1; k < edges.length; k++) {
    const x = edges[k - 1],
      w = edges[k] - x;
    const span = placed.filter(
      ({ row, left }) => left <= x && x < left + row.width,
    );
    span.forEach(({ row, left, top }, i) => {
      const prev = span[i - 1],
        next = span[i + 1];
      const start = prev
        ? Math.max(0, Math.round((prev.top + prev.row.h - top) / 2))
        : 0;
      const end = next
        ? Math.min(row.h, Math.round((row.h + next.top - top) / 2))
        : row.h;
      if (end <= start) return;
      const sx = x - left,
        pad = row.pad ?? 0;
      const f = Math.min(FEATHER, start);
      if (f) {
        const t = mk(w, f),
          tg = t.getContext('2d', { willReadFrequently: true });
        tg.drawImage(row.c, sx, pad + start - f, w, f, 0, 0, w, f);
        const e = tg.getImageData(0, 0, w, f);
        for (let y = 0; y < f; y++)
          for (let px = 0; px < w; px++)
            e.data[(y * w + px) * 4 + 3] *= (y + 0.5) / (f + 1);
        tg.putImageData(e, 0, 0);
        g.drawImage(t, x, top + start - f);
      }
      g.drawImage(
        row.c,
        sx,
        pad + start,
        w,
        end - start,
        x,
        top + start,
        w,
        end - start,
      );
    });
  }
  return out;
}

// Best effort: each strip is the center meridian of a pinhole picture at its step's pan, so it goes on the
// sphere as a thin picture that many degrees wide, with rows mapped to latitude through the lens.
export function paintStrips(rows, step, done, sp, calib) {
  const rad = Math.PI / 180,
    th = Math.tan((calib.fovH * rad) / 2);
  sp.calib = calib;
  for (const row of rows) {
    if (!row.strips.length || row.firstPanUnits === undefined) continue;
    const from = done.get(row) || 0;
    for (let i = from; i < row.strips.length; i++) {
      const s = row.strips[i];
      // The next cut can still blend into the last FEATHER pixels, even
      // across several unusually narrow strips. Row cleanup flushes them.
      if (!row.finalized && s.x + s.w > row.width - FEATHER) break;
      const t = document.createElement('canvas');
      t.width = s.w;
      t.height = row.h;
      t.getContext('2d').drawImage(
        row.c,
        s.x,
        row.pad ?? 0,
        s.w,
        row.h,
        0,
        0,
        s.w,
        row.h,
      );
      const cx = s.srcX + s.w / 2, // where in its picture the strip's middle was
        yaw = (row.firstPanUnits + s.step * step) * calib.panDegPerUnit,
        off = Math.atan(((cx - row.picW / 2) / (row.picW / 2)) * th) / rad;
      sp.paint(
        t,
        yaw + off,
        row.tilt * (calib.tiltDegPerUnit ?? calib.panDegPerUnit),
        (2 * Math.atan((th * s.w) / row.picW)) / rad,
        calib.fovV,
      );
      done.set(row, i + 1);
    }
  }
}

// deps: { snap(): Promise<ImageBitmap> (the chosen picture size), step(dx, dy): Promise<void> (one small move,
// resolves once sent), pose(): { pan, tilt } (the page's estimate, only used to paint the sphere), moved(dx, dy) (measured displacement, including zero at a wall),
// An ambiguous or cancelled measurement, or a shift opposite to the step, does not call moved. travelBy(dx): Promise<void>
// (one fast trip sideways by these units, resolves once the picture settles), cancelled(), note(text), update(state) }.
// plan: { step (units), multi (several rows: bottom wall, then up by measured shifts), maxRows (8), hd, waitMs? }.
// Rows never use the lens or limits: walls are found from measured shifts and rows are placed by them.
// Resolves { rows, steps, cancelled, partial, approximate }.
export async function stripScan(d, plan) {
  // A failed picture can leave a previous frame in settling or a wall search.
  // Own every open bitmap until the scan exits. Prune closed frames on each
  // capture so this recovery detail stays bounded during long scans.
  const pictures = new Set();
  try {
    return await scanPictures(
      {
        ...d,
        snap: async () => {
          const bmp = await d.snap();
          for (const previous of pictures)
            if (!previous.width) pictures.delete(previous);
          pictures.add(bmp);
          return bmp;
        },
      },
      plan,
    );
  } finally {
    for (const bmp of pictures) bmp.close();
  }
}

async function scanPictures(d, plan) {
  const wait = plan.waitMs ?? STRIP_WAIT_MS,
    state = { rows: [], steps: 0, note: '' };
  const say = (t) => {
    state.note = t;
    d.note(t);
    d.update(state);
  };
  const over = () => d.cancelled();
  const first = analyze(await d.snap());
  let noise = 0;
  try {
    await sleep(1200);
    if (over())
      return { rows: state.rows, steps: 0, cancelled: true, partial: true };
    const b = analyze(await d.snap());
    try {
      noise = lim.diff(first.small, b.small);
    } finally {
      b.bmp.close();
    }
  } finally {
    first.bmp.close();
  }
  // a picture once the neck has settled: two consecutive small grays that match
  async function settle() {
    await sleep(wait);
    let prev = analyze(await d.snap());
    for (let k = 0; k < 6 && !over(); k++) {
      const cur = analyze(await d.snap());
      const ok = lim.same(lim.diff(prev.small, cur.small), noise);
      prev.bmp.close();
      prev = cur;
      if (ok) break;
    }
    return prev;
  }
  const stillPx = (pic) => (STILL_PX_PER_640 * pic.w) / 640;
  const expectPx = (w) => 0.043 * w * (plan.step / 4);
  // the sideways shift of `cur` against `prev`: px, positive when the camera turned toward +pan
  let mvy = 0; // the vertical offset of the latest measure() (px, positive: cur's content sits higher)
  function measure(prev, cur) {
    mvy = 0;
    const c = lim.imageShift(prev.hi, cur.hi, 'pan');
    if (!c) return null; // no unique match: neither movement nor a wall is confirmed
    const est = c.sx * prev.w;
    const rx = 6,
      ry = Math.round((VRANGE * prev.h) / 360),
      r = refine(prev.full, cur.full, prev.w, prev.h, est, 0, rx, ry, 'x'),
      z = refine(prev.full, cur.full, prev.w, prev.h, 0, 0, 0, ry, 'x');
    // Allow the same vertical wobble at a wall. A pan must beat zero pan.
    if (z.score <= r.score) return 0;
    mvy = r.sy;
    return r.sx;
  }
  // Step toward -pan until the picture stops sliding (3 near-zero measurements in a row).
  async function seekWall() {
    say('Looking for the left wall.');
    let prev = await settle(),
      still = 0,
      ambiguous = 0,
      wall = false;
    for (let i = 0; i * plan.step < MAX_UNITS && !over(); i++) {
      await d.step(-plan.step, 0);
      const cur = await settle(),
        match = measure(prev, cur),
        // A significant shift toward +pan contradicts this -pan step (Q1475):
        // leave it unmeasured, as for an ambiguous match.
        s = match === null || match >= stillPx(cur) ? null : Math.abs(match);
      prev.bmp.close();
      prev = cur;
      if (s === null) {
        still = 0;
        if (++ambiguous >= 3)
          throw new Error(
            'Too little image detail to confirm movement; scan stopped.',
          );
      } else if (s < stillPx(cur)) {
        d.moved(0, 0);
        ambiguous = 0;
        if (++still >= WALL_STILLS) {
          wall = true;
          break;
        }
      } else {
        ambiguous = 0;
        still = 0;
        d.moved(-plan.step, 0);
      }
      say(`Looking for the left wall (${i + 1} steps).`);
    }
    prev.bmp.close();
    if (!over() && !wall)
      throw new Error(
        'Left wall not found before the safety limit; coverage is partial.',
      );
  }
  async function scanRow(r, place) {
    const row = newRow(first.h);
    state.rows.push(row);
    // Measure reversal steps too: either one may move despite backlash.
    let prev = await settle();
    for (let k = 0; k < THROWAWAY && !over(); k++) {
      await d.step(plan.step, 0);
      const cur = await settle();
      const shift = measure(prev, cur);
      prev.bmp.close();
      prev = cur;
      // A significant reverse shift cannot settle the commanded step. Stop
      // here, as for an ambiguous reversal match, leaving it unmeasured.
      if (shift === null || shift <= -stillPx(cur)) {
        prev.bmp.close();
        throw new Error(
          'Too little image detail to confirm movement; coverage is partial.',
        );
      }
      if (Math.abs(shift) < stillPx(cur)) {
        d.moved(0, 0);
      } else {
        row.moves = (row.moves || 0) + 1;
        d.moved(plan.step, 0);
      }
    }
    let Xc = 0,
      still = 0,
      ambiguous = 0,
      wall = false,
      pend = { pic: prev, Xc: 0, B: null, step: 0, vy: 0, gain: 1 },
      s = expectPx(prev.w);
    const gains = [];
    let vy = 0, // this row's vertical drift, px
      referenceGain = 1; // cumulative exposure relative to the first picture
    row.picW = prev.w;
    row.firstPanUnits = d.pose().pan;
    row.firstGray = { full: prev.full, hi: prev.hi, w: prev.w, h: prev.h };
    row.tilt = d.pose().tilt;
    place(row);
    try {
      for (let i = 1; i * plan.step <= MAX_UNITS && !over(); i++) {
        await d.step(plan.step, 0);
        const cur = await settle(),
          m = measure(prev, cur);
        // Reverse motion is inconsistent with this step. Retry within the
        // same three-measurement budget as an ambiguous image match.
        if (m === null || m <= -stillPx(cur)) {
          cur.bmp.close();
          still = 0;
          if (++ambiguous >= 3) break;
          continue;
        }
        ambiguous = 0;
        if (Math.abs(m) < stillPx(cur)) {
          d.moved(0, 0);
          cur.bmp.close();
          if (++still >= WALL_STILLS) {
            wall = true;
            break;
          }
          continue;
        }
        still = 0;
        s = m;
        // the slice goes where the picture really sits: drift up or down, within limits
        vy = Math.max(-VDRIFT, Math.min(VDRIFT, vy * VLEAK + mvy));
        referenceGain *= overlapGain(prev, cur, m, mvy);
        gains.unshift(Math.max(GAIN_MIN, Math.min(GAIN_MAX, referenceGain)));
        gains.length = Math.min(gains.length, GAIN_W.length);
        const gain = smooth(gains);
        row.moves = (row.moves || 0) + 1;
        d.moved(plan.step, 0);
        const mid = Xc + s / 2;
        if (pend.B === null) {
          pend.B = Xc - s / 2;
          row.origin = pend.B;
          row.ox = row.baseX + row.origin;
        }
        cut(row, pend.pic, pend.Xc, pend.B, mid, pend.step, pend.vy, pend.gain);
        pend.pic.bmp.close();
        pend = { pic: cur, Xc: Xc + s, B: mid, step: i, vy, gain };
        prev = cur;
        Xc += s;
        state.steps++;
        say(`Row ${r + 1}: ${row.strips.length} strips.`);
      }
    } finally {
      if (pend.B !== null)
        cut(
          row,
          pend.pic,
          pend.Xc,
          pend.B,
          Xc + s / 2,
          pend.step,
          pend.vy,
          pend.gain,
        );
      pend.pic.bmp.close();
      row.finalized = true;
      d.update(state);
    }
    if (!over() && !wall)
      throw new Error(
        ambiguous >= 3
          ? 'Too little image detail; coverage is partial.'
          : 'Right wall not found before the safety limit; coverage is partial.',
      );
    return row;
  }
  // Vertical shift of `cur` against `prev`, px: negative when the camera tilted up (content moves down).
  function measureV(prev, cur) {
    const c = lim.imageShift(prev.hi, cur.hi, 'tilt');
    if (!c) return null;
    const est = c.sy * prev.h,
      r = refine(prev.full, cur.full, prev.w, prev.h, 0, est, 2, 6, 'y'),
      z = refine(prev.full, cur.full, prev.w, prev.h, 0, 0, 2, 2, 'y');
    return z.score <= r.score ? z.sy : r.sy;
  }
  const stillV = (pic) => (STILL_PX_PER_640 * pic.h) / 360;
  // Step down until the picture stops sliding vertically (3 near-zero measurements in a row, after 2
  // throwaway steps for the turn-around).
  async function bottomWall() {
    say('Looking for the bottom wall.');
    let prev = await settle(),
      still = 0,
      ambiguous = 0,
      wall = false;
    for (let i = 0; i * plan.step < MAX_UNITS && !over(); i++) {
      await d.step(0, -plan.step);
      const cur = await settle(),
        match = measureV(prev, cur),
        // Content sliding down means the camera tilted up, against this
        // downward step (Q1475): leave it unmeasured, as for an ambiguous match.
        s = match === null || match <= -stillV(cur) ? null : Math.abs(match);
      prev.bmp.close();
      prev = cur;
      if (s === null) {
        still = 0;
        if (++ambiguous >= 3)
          throw new Error(
            'Too little image detail to confirm tilt; coverage is partial.',
          );
      } else if (s < stillV(cur)) {
        d.moved(0, 0);
        ambiguous = 0;
        if (i >= THROWAWAY && ++still >= WALL_STILLS) {
          wall = true;
          break;
        }
      } else {
        ambiguous = 0;
        still = 0;
        d.moved(0, -plan.step);
      }
      say(`Looking for the bottom wall (${i + 1} steps).`);
    }
    prev.bmp.close();
    if (!over() && !wall)
      throw new Error(
        'Bottom wall not found before the safety limit; coverage is partial.',
      );
  }
  // Step up until the measured shifts add up to CLIMB of the picture height, or the top wall (3 stills after
  // 2 throwaway steps). Returns { accum (px, the measured content shift: negative going up), top }.
  async function climb() {
    let prev = await settle(),
      accum = 0,
      still = 0,
      ambiguous = 0,
      top = false;
    for (
      let i = 0;
      i * plan.step < MAX_UNITS && Math.abs(accum) < CLIMB * prev.h && !over();
      i++
    ) {
      await d.step(0, plan.step);
      const cur = await settle(),
        match = measureV(prev, cur),
        // Content sliding up means the camera tilted down, against this
        // upward step (Q1475): leave it unmeasured, as for an ambiguous match.
        s = match === null || match >= stillV(cur) ? null : match;
      prev.bmp.close();
      prev = cur;
      if (s === null) {
        still = 0;
        if (++ambiguous >= 3)
          throw new Error(
            'Too little image detail to confirm tilt; coverage is partial.',
          );
      } else if (Math.abs(s) < stillV(cur)) {
        d.moved(0, 0);
        ambiguous = 0;
        if (i >= THROWAWAY && ++still >= WALL_STILLS) {
          top = true;
          break;
        }
      } else {
        ambiguous = 0;
        still = 0;
        accum += s;
        d.moved(0, plan.step);
      }
      say(`Stepping up (${Math.round((Math.abs(accum) / prev.h) * 100)}%).`);
    }
    const short = Math.abs(accum) < CLIMB * prev.h;
    prev.bmp.close();
    if (!over() && !top && short)
      throw new Error('Tilt safety limit reached; coverage is partial.');
    return { accum, top };
  }
  const maxRows = plan.multi ? (plan.maxRows ?? 8) : 1;
  let ref = null,
    master = { x: 0, y: 0 },
    climbed = 0,
    topReached = false;
  if (plan.multi) await bottomWall();
  for (let r = 0; r < maxRows && !over(); r++) {
    await seekWall();
    if (over()) break;
    const row = await scanRow(r, (row) => {
      if (r > 0 && row.firstGray) {
        const a = alignRows(ref, row.firstGray, climbed);
        master = { x: master.x + a.sx, y: master.y + a.sy };
        row.alignedBy = a;
      }
      if (row.alignedBy?.guess) state.approximate = true;
      ref = row.firstGray;
      row.baseX = master.x + row.firstGray.w / 2;
      row.ox = row.baseX;
      row.oy = master.y;
    });
    d.update(state);
    if (!plan.multi || topReached || r + 1 >= maxRows || over()) break;
    // up at the right wall by small measured steps, then one fast trip back to the left
    say(`Row ${r + 1} done: stepping up.`);
    const c = await climb();
    if (over()) break;
    const tiltDelta = d.pose().tilt - row.tilt;
    topReached = c.top;
    // climb() excludes still frames. Any confirmed net shift upward exposes
    // a new band, even when the wall clipped the last commanded step.
    if (topReached && c.accum >= 0) break;
    climbed =
      !topReached && plan.tiltPixelsPerUnit
        ? -tiltDelta * plan.tiltPixelsPerUnit(first.h)
        : -Math.abs(c.accum);
    if (
      d.travelBy &&
      row.moves > 0 &&
      !(await d.travelBy(-row.moves * plan.step))
    )
      throw new Error('Could not reach the next row; coverage is partial.');
  }
  const cancelled = over(),
    capped = !!plan.multi && !topReached && !cancelled;
  say(
    cancelled
      ? 'Strip scan stopped. Partial coverage.'
      : capped
        ? `Strip scan partial. Reached the ${maxRows}-row limit before confirming the top wall.`
        : state.approximate
          ? 'Strip scan done. Some row alignment is approximate.'
          : 'Strip scan done.',
  );
  return {
    rows: state.rows,
    steps: state.steps,
    cancelled,
    partial: cancelled || capped,
    approximate: state.approximate,
  };
}
