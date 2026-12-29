// The room as a photo sphere: an equirectangular canvas (2048 x 1024 = 360 x 180 degrees; yaw 0 is the
// estimated pan 0, pitch 0 the estimated tilt 0, yaw grows to the right, pitch grows upward). Every picture
// the camera takes is painted where it points: each canvas pixel in the picture's footprint is turned into
// a ray, rotated into the camera (pan = yaw, then tilt = pitch) and looked up in the picture through a
// pinhole lens (fovH, fovV degrees); newer pictures go over older ones, with a soft edge. A coarse age map
// (one cell per 4 x 4 pixels, seconds since 2020) remembers when each place was last seen, so the on-screen
// view can dim stale areas; exports never dim. The sphere is kept in IndexedDB per bridge address. It holds
// no camera data anywhere but this browser, and nothing leaves it unless the person downloads it.
export const W = 2048,
  H = 1024;
export const AW = 512,
  AH = 256;
export const EPOCH = 1577836800; // 2020-01-01
const rad = Math.PI / 180;
const SRC_W = 480,
  SRC_H = 270;

// JPEGs have no alpha. Four neighboring pixels share one coverage cell.
function restoreAlpha(image, ages) {
  const data = image.data;
  let alpha = 3;
  for (let y = 0; y < H; y++) {
    const row = (y >> 2) * AW;
    for (let x = 0; x < AW; x++, alpha += 16) {
      const opacity = ages[row + x] ? 255 : 0;
      data[alpha] =
        data[alpha + 4] =
        data[alpha + 8] =
        data[alpha + 12] =
          opacity;
    }
  }
}

// Cell ages are whole seconds. New saves also keep each cell's newest capture
// as a millisecond offset from that second (Q1199); NO_OFFSET marks a cell
// whose subsecond is unknown (older records, journal-only ages).
const NO_OFFSET = -32768;
const stampOf = (ms) => Math.max(1, Math.round(ms / 1000) - EPOCH);
// The newest capture time a restored cell can stand for. With its saved
// subsecond that is exact. Without one, every capture that rounds to the same
// second counts as not newer, so the restored picture is kept: the explicit
// equal-second policy for older records (Q1052).
const cellBound = (age, ms) =>
  !age ? 0 : ms && stampOf(ms) === age ? ms : (EPOCH + age) * 1000 + 500;
function offsetsOf(ages, cellMs) {
  const offsets = new Int16Array(AW * AH).fill(NO_OFFSET);
  if (cellMs)
    for (let i = 0; i < offsets.length; i++) {
      const offset = cellMs[i] - (EPOCH + ages[i]) * 1000;
      if (ages[i] && cellMs[i] && offset >= -500 && offset < 500)
        offsets[i] = offset;
    }
  return offsets;
}
// Per cell, the subsecond of a source whose age the result kept. Sources
// that agree on a cell's second but differ in milliseconds keep the newer.
function chooseOffsets(ages, sources) {
  const offsets = new Int16Array(AW * AH).fill(NO_OFFSET);
  for (const source of sources) {
    const from = source?.ageOffsets;
    if (!from || from.length !== offsets.length) continue;
    for (let i = 0; i < offsets.length; i++)
      if (
        from[i] !== NO_OFFSET &&
        source.ages[i] === ages[i] &&
        (offsets[i] === NO_OFFSET || from[i] > offsets[i])
      )
        offsets[i] = from[i];
  }
  return offsets;
}

export function createSphere() {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const cx = canvas.getContext('2d', { willReadFrequently: true });
  const ages = new Uint32Array(AW * AH);
  // Each cell's newest capture in exact milliseconds, or 0 when unknown.
  let cellMs;
  const setCellTimes = (offsets) => {
    if (!offsets?.length || offsets.length !== ages.length) {
      cellMs?.fill(0);
      return;
    }
    cellMs ??= new Float64Array(AW * AH);
    for (let i = 0; i < cellMs.length; i++)
      cellMs[i] =
        ages[i] && offsets[i] !== NO_OFFSET
          ? (EPOCH + ages[i]) * 1000 + offsets[i]
          : 0;
  };
  // Allocate per-pixel times on first paint. Positive values are exact capture
  // milliseconds; negative values retain a restored cell's newest possible
  // capture (cellBound) until that pixel is refreshed. The baseline is fixed
  // when restored: painting a neighbor must not advance it (Q994, Q1200).
  let pixelMs;
  const resetPixelTimes = () => {
    if (pixelMs)
      for (let i = 0; i < pixelMs.length; i++) {
        const cell = ageCell(i);
        pixelMs[i] = -cellBound(ages[cell], cellMs?.[cell]);
      }
  };
  const src = document.createElement('canvas');
  src.width = SRC_W;
  src.height = SRC_H;
  const sx = src.getContext('2d', { willReadFrequently: true });
  sx.globalCompositeOperation = 'copy'; // each source carries its own coverage
  const listeners = new Set();
  const changed = (reason) => {
    for (const f of listeners) f(reason);
  };
  // Local edit numbers let a save freeze its exact footprint while painting continues.
  // Allocate the map only for canvases that are actually painted.
  let edits,
    edit = 0,
    cleared = 0,
    restores = 0;
  const me = {
    canvas,
    ages,
    calib: null, // { fovH, fovV, panDegPerUnit, tiltDegPerUnit } once measured
    painted: 0,
    onChange: (fn) => listeners.add(fn),
    get edit() {
      return edit;
    },
    // Counts restore notifications, raised before any listener sees one.
    get restores() {
      return restores;
    },
    get cleared() {
      return cleared;
    },
    ageOffsets() {
      return offsetsOf(ages, cellMs);
    },
    // Replace the age map (with its subseconds, if known) without painting.
    setAges(newAges, offsets) {
      ages.set(newAges);
      setCellTimes(offsets);
    },
    // Whether any pixel or clear from edits in (after, upTo] is still live.
    holds(after, upTo) {
      if (cleared > after && cleared <= upTo) return true;
      if (!edits) return false;
      for (let i = 0; i < edits.length; i++)
        if (edits[i] > after && edits[i] <= upTo) return true;
      return false;
    },
    footprint(since) {
      since = Math.max(since, cleared);
      if (!edits || since === edit) return null;
      const footprint = edits.slice();
      for (let i = 0; i < footprint.length; i++)
        if (footprint[i] <= since) footprint[i] = 0;
      return footprint;
    },
    captureTimes(footprint) {
      const times = {};
      if (pixelMs && footprint)
        for (let i = 0; i < footprint.length; i++)
          if (footprint[i] && pixelMs[i] > 0) times[footprint[i]] = pixelMs[i];
      return times;
    },
    markFootprint(snapshot, offset) {
      const { footprint } = snapshot;
      edit = snapshot.edit + offset;
      if (snapshot.cleared) cleared = snapshot.cleared + offset;
      if (!footprint) return;
      edits ??= new Uint32Array(W * H);
      if (!pixelMs && snapshot.captureTimes) {
        pixelMs = new Float64Array(W * H);
        resetPixelTimes();
      }
      for (let i = 0; i < footprint.length; i++)
        if (footprint[i]) {
          edits[i] = footprint[i] + offset;
          if (pixelMs && snapshot.captureTimes?.[footprint[i]])
            pixelMs[i] = snapshot.captureTimes[footprint[i]];
        }
    },
    clear() {
      cleared = ++edit;
      cx.clearRect(0, 0, W, H);
      ages.fill(0);
      cellMs?.fill(0);
      pixelMs?.fill(0);
      me.painted = 0;
      changed('clear');
    },
    // A finished calibration replaces the entire room as one local edit. The
    // clear revision also fences older saves that are still encoding.
    replaceWith(projected) {
      cx.globalCompositeOperation = 'copy';
      try {
        cx.drawImage(projected.canvas, 0, 0);
      } finally {
        cx.globalCompositeOperation = 'source-over';
      }
      cleared = ++edit;
      ages.set(projected.ages);
      setCellTimes(projected.ageOffsets?.());
      resetPixelTimes();
      me.calib = projected.calib;
      me.painted = projected.painted;
      changed('paint');
    },
    adoptMerge({ image, apply, packed }, snapshot) {
      if (cleared > snapshot.edit) return;
      const live = cx.getImageData(0, 0, W, H);
      const pixels = new Uint32Array(live.data.buffer);
      const merged = new Uint32Array(image.data.buffer);
      const mergedAges = packed.ages;
      const mergedOffsets = packed.ageOffsets?.length
        ? Int16Array.from(packed.ageOffsets)
        : new Int16Array(AW * AH).fill(NO_OFFSET);
      const liveOffsets = offsetsOf(ages, cellMs);
      for (let i = 0; i < pixels.length; i++) {
        // Paint can continue while a save encodes or waits on IndexedDB.
        if (edits?.[i] > snapshot.edit) {
          const cell = ageCell(i);
          mergedAges[cell] = ages[cell];
          mergedOffsets[cell] = liveOffsets[cell];
        } else if (!apply?.[i]) {
          pixels[i] = merged[i];
          if (pixelMs) pixelMs[i] = 0;
        }
      }
      cx.putImageData(live, 0, 0);
      const liveAges = ages.slice();
      ages.set(mergedAges);
      setCellTimes(mergedOffsets);
      if (pixelMs)
        for (let i = 0; i < pixelMs.length; i++) {
          // Seed adopted pixels after all continuing edits have reconciled
          // the shared ages, preserving the merge's conservative ordering.
          const cell = ageCell(i);
          if (!pixelMs[i] || liveAges[cell] !== mergedAges[cell])
            pixelMs[i] = -cellBound(mergedAges[cell], cellMs?.[cell]);
        }
      if (me.calib === snapshot.calib) me.calib = packed.calib;
      changed('merge');
    },
    // Paint one picture (anything drawImage takes). Returns false if it could not be read.
    // newestOnly: a picture taken before what a place already shows leaves that
    // place alone (a slow decode of an older snapshot can finish late), and still
    // fills the places nothing newer has covered.
    paint(
      bitmap,
      panDeg,
      tiltDeg,
      fovH,
      fovV,
      takenAt = Date.now(),
      newestOnly = false,
    ) {
      let img;
      try {
        sx.drawImage(bitmap, 0, 0, SRC_W, SRC_H);
        img = sx.getImageData(0, 0, SRC_W, SRC_H).data;
      } catch {
        return false;
      }
      const yaw = panDeg * rad,
        pitch = tiltDeg * rad,
        th = Math.tan((fovH * rad) / 2),
        tv = Math.tan((fovV * rad) / 2);
      const cy = Math.cos(yaw),
        sy = Math.sin(yaw),
        cp = Math.cos(pitch),
        sp = Math.sin(pitch);
      // camera axes in the world (x right, y up, z ahead at yaw 0)
      const fx = cp * sy,
        fy = sp,
        fz = cp * cy,
        rx = cy,
        rz = -sy,
        ux = -sp * sy,
        uy = cp,
        uz = -sp * cy;
      // the footprint: rays through the picture's border give the rows and the sideways reach
      let latMin = 90,
        latMax = -90,
        reach = 0;
      for (let i = 0; i < 64; i++) {
        const t = i / 16,
          e = Math.floor(t) % 4,
          f = t - Math.floor(t);
        const nx =
            e === 0 ? -1 + 2 * f : e === 2 ? 1 - 2 * f : e === 1 ? 1 : -1,
          ny = e === 0 ? 1 : e === 2 ? -1 : e === 1 ? 1 - 2 * f : -1 + 2 * f;
        const ax = nx * th,
          ay = ny * tv;
        const dx = fx + ax * rx + ay * ux,
          dy = fy + ay * uy,
          dz = fz + ax * rz + ay * uz;
        const l = Math.hypot(dx, dy, dz),
          lat = Math.asin(dy / l) / rad;
        let dl = Math.atan2(dx, dz) / rad - panDeg;
        dl = ((((dl + 180) % 360) + 360) % 360) - 180;
        latMin = Math.min(latMin, lat);
        latMax = Math.max(latMax, lat);
        reach = Math.max(reach, Math.abs(dl));
      }
      if (Math.abs(tiltDeg) + fovV / 2 >= 89) {
        reach = 180;
        if (tiltDeg > 0) latMax = 90;
        else latMin = -90;
      }
      const y0 = Math.max(0, Math.floor((0.5 - (latMax + 1) / 180) * H)),
        y1 = Math.min(H, Math.ceil((0.5 - (latMin - 1) / 180) * H)),
        rows = y1 - y0;
      if (rows <= 0) return true;
      const band = cx.getImageData(0, y0, W, rows),
        out = band.data;
      const mid = Math.round(((((panDeg / 360 + 0.5) % 1) + 1) % 1) * W),
        half = Math.min(W / 2, Math.ceil(((reach + 1) / 360) * W));
      edits ??= new Uint32Array(W * H);
      if (!pixelMs) {
        pixelMs = new Float64Array(W * H);
        resetPixelTimes();
      }
      cellMs ??= new Float64Array(AW * AH);
      const nextEdit = edit + 1;
      const stamp = stampOf(takenAt);
      let wrote = 0;
      for (let y = y0; y < y1; y++) {
        const lat = (0.5 - (y + 0.5) / H) * Math.PI,
          cl = Math.cos(lat),
          dy = Math.sin(lat);
        for (let k = -half; k <= half; k++) {
          const x = (((mid + k) % W) + W) % W;
          const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI,
            dx = cl * Math.sin(lon),
            dz = cl * Math.cos(lon);
          const cz = dx * fx + dy * fy + dz * fz;
          if (cz <= 1e-6) continue;
          const nx = (dx * rx + dz * rz) / cz / th,
            ny = (dx * ux + dy * uy + dz * uz) / cz / tv;
          if (nx < -1 || nx > 1 || ny < -1 || ny > 1) continue;
          const cell = (y >> 2) * AW + (x >> 2),
            px = y * W + x;
          // Judge each pixel by what it shows, including its own retained
          // restored age. Unpainted pixels are free.
          if (newestOnly && out[((y - y0) * W + x) * 4 + 3]) {
            // A live pixel's exact time, or a restored one's fixed bound.
            if (Math.abs(pixelMs[px]) > takenAt) continue;
          }
          const u = Math.min(SRC_W - 1, Math.floor(((nx + 1) / 2) * SRC_W)),
            v = Math.min(SRC_H - 1, Math.floor(((1 - ny) / 2) * SRC_H));
          const s = (v * SRC_W + u) * 4,
            o = ((y - y0) * W + x) * 4;
          const alpha = img[s + 3] / 255;
          if (!alpha) continue;
          // Feather over existing coverage. On an empty pixel keep the
          // source's own opacity, including partially covered strip edges.
          const dst = out[o + 3] / 255;
          const edge = Math.min(
            1,
            (1 - Math.max(Math.abs(nx), Math.abs(ny))) * 8,
          );
          const srcAlpha = dst ? alpha * edge : alpha;
          if (!srcAlpha) continue;
          const outAlpha = srcAlpha + dst * (1 - srcAlpha);
          const weight = srcAlpha / outAlpha;
          for (let channel = 0; channel < 3; channel++)
            out[o + channel] += (img[s + channel] - out[o + channel]) * weight;
          out[o + 3] = 255 * outAlpha;
          edits[px] = nextEdit;
          pixelMs[px] = takenAt;
          // Filling an older pixel must not lower its cell's newer metadata
          // used for stale-area dimming and compact persisted ages. A cell
          // whose second is known only from an older record stays unknown.
          if (!newestOnly || stamp > ages[cell]) cellMs[cell] = takenAt;
          else if (stamp === ages[cell] && cellMs[cell])
            cellMs[cell] = Math.max(cellMs[cell], takenAt);
          ages[cell] = newestOnly ? Math.max(ages[cell], stamp) : stamp;
          wrote++;
        }
      }
      if (!wrote) return true; // everything it covers is already newer
      edit = nextEdit;
      cx.putImageData(band, 0, y0);
      me.painted++;
      changed('paint');
      return true;
    },
    // The canvas cropped to a yaw/pitch box in degrees (null: all of it), unpainted places dark.
    crop(box) {
      const x0 = box ? Math.max(0, Math.floor((box.yaw0 / 360 + 0.5) * W)) : 0,
        x1 = box ? Math.min(W, Math.ceil((box.yaw1 / 360 + 0.5) * W)) : W,
        y0 = box ? Math.max(0, Math.floor((0.5 - box.pitch1 / 180) * H)) : 0,
        y1 = box ? Math.min(H, Math.ceil((0.5 - box.pitch0 / 180) * H)) : H;
      const c = document.createElement('canvas');
      c.width = Math.max(1, x1 - x0);
      c.height = Math.max(1, y1 - y0);
      const g = c.getContext('2d');
      g.fillStyle = '#0b0f14';
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(canvas, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
      return c;
    },
    // Saved form: a JPEG of the canvas plus the age map (so unpainted places stay empty).
    async pack(onSnapshot, expires) {
      const flat = document.createElement('canvas');
      flat.width = W;
      flat.height = H;
      const g = flat.getContext('2d');
      g.fillStyle = '#000';
      g.fillRect(0, 0, W, H);
      g.drawImage(canvas, 0, 0);
      const savedAges = new Uint32Array(ages),
        ageOffsets = offsetsOf(ages, cellMs),
        calib = me.calib;
      onSnapshot?.({ canvas: flat, ages: savedAges, ageOffsets, calib });
      // Time out the callback itself so even a callback retained by the browser
      // can't keep this pack (and its snapshot) waiting after the deadline.
      const blob = await withDeadline(encodeJpeg(flat, 0.85), expires);
      return { blob, ages: savedAges, ageOffsets, calib };
    },
    async unpack(p, current = () => true, onRestored) {
      const bmp = p.canvas ? null : await createImageBitmap(p.blob);
      if (!current()) {
        bmp?.close();
        return;
      }
      cx.clearRect(0, 0, W, H);
      cx.drawImage(bmp ?? p.canvas, 0, 0);
      bmp?.close();
      ages.set(p.ages);
      setCellTimes(p.ageOffsets);
      // Discard prior capture times and seed each pixel from the restored map
      // (Q877). Its baseline then stays fixed until that pixel is refreshed.
      resetPixelTimes();
      if (!p.maskedCanvas || !p.canvas) {
        const d = cx.getImageData(0, 0, W, H);
        restoreAlpha(d, ages);
        cx.putImageData(d, 0, 0);
      }
      me.calib = p.calib ?? null;
      me.painted = ages.some(Boolean) ? 1 : 0;
      // Finalize saved edits and fallback footprints before listeners can paint
      // (synchronously or in a microtask before the awaiting keeper resumes).
      onRestored?.(edit);
      restores++;
      changed('restore');
    },
  };
  return me;
}

// Keeping it: one record per bridge address, saved a moment after the last change,
// or at most MAX_DIRTY after the first unsaved change when paints never pause.
const QUIET = 4000,
  MAX_DIRTY = 10000;
const DB = 'ghostjack-sphere',
  STORE = 'spheres';
let dbp = null,
  db;
const open = () =>
  (dbp ??= new Promise((resolve, reject) => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    } catch (e) {
      reject(e);
    }
  }));
const run = async (mode, fn) => {
  // Once open, queue the transaction before returning to the caller.
  db ??= await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
};
// Counter reads still waiting on the store, by storage key rather than by
// room object: each reconnect or room switch creates a new room, and its
// blocked reads must stay bounded together with the earlier rooms' (Q1209).
// Each request remembers the room that made it.
const blockedWrites = new Map();
function unqueue(key, reservation) {
  const queued = blockedWrites.get(key);
  if (!queued) return;
  queued.delete(reservation);
  if (!queued.size) blockedWrites.delete(key);
}
// A single-element array key holds the counter, separate from the room JPEG.
async function reserveSequence(selected, reservation) {
  let sequence;
  const request = { count: 1, room: selected };
  let queued = blockedWrites.get(selected.key);
  if (!queued) blockedWrites.set(selected.key, (queued = new Map()));
  queued.set(reservation, request);
  try {
    // Paint can supersede a reservation while the initial open is pending.
    db ??= await open();
    if (!request.count) return;
    await run('readwrite', (store) => {
      const counterKey = [selected.key];
      const get = store.get(counterKey);
      request.tx = store.transaction;
      get.onsuccess = () => {
        unqueue(selected.key, reservation);
        sequence = (get.result ?? 0) + request.count;
        store.put(sequence, counterKey);
      };
    });
  } catch (error) {
    // Only an intentionally superseded reservation has transferred its count.
    if (request.count) throw error;
  } finally {
    unqueue(selected.key, reservation);
  }
  return sequence;
}
// This scope must contain only ordering metadata. A blocked reservation can
// outlive many save attempts; its callbacks must never retain their snapshots.
function reserveEdit(selected, edit) {
  // A restored room can hold translated copies of a reservation that rejected
  // after the restore. Never reuse those; reserve the edit afresh (Q1295).
  selected.reservations = selected.reservations.filter((r) => !r.failed);
  const previous = selected.reservations.at(-1);
  if (previous?.edit === edit) return previous;
  const reservation = { edit };
  reservation.ready = reserveSequence(selected, reservation).then(
    (sequence) => (reservation.sequence = sequence),
    (error) => {
      reservation.failed = true;
      selected.reservations = selected.reservations.filter(
        (r) => r !== reservation,
      );
      throw error;
    },
  );
  if (edit > selected.savedEdit) selected.reservations.push(reservation);
  return reservation;
}
// Failed encodes need ordering boundaries only while those boundaries still
// own dirty paint, a clear, or a journal awaiting retirement. In-flight saves
// keep their own frozen arrays, so compacting this list cannot reorder them.
function compactReservations(sphere, selected, footprint, cleared, latest) {
  const edits = new Set(footprint);
  if (cleared) edits.add(cleared);
  edits.delete(0);
  const owners = new Set();
  for (const edit of edits) {
    const owner = selected.reservations.find((r) => r.edit >= edit);
    if (owner) owners.add(owner);
  }
  selected.reservations = selected.reservations.filter(
    (r) => owners.has(r) || r.checkpointed,
  );
  const queued = blockedWrites.get(selected.key);
  const successor = queued?.get(latest);
  if (!successor || queued.size < 2) return;
  // A frozen JPEG or reload fallback can still use an overwritten boundary.
  const retained = new Set(selected.reservations);
  for (const r of selected.deferred?.reservations ?? []) retained.add(r);
  for (const entry of saves.get(selected.key) ?? [])
    for (const r of entry.snapshot.reservations) retained.add(r);
  for (const r of fallbacks.get(selected.key)?.reservations ?? [])
    retained.add(r);
  // A restored room's translated boundaries share their original's request.
  for (const r of [...retained])
    for (let o = r.original; o; o = o.original) retained.add(o);
  // An earlier room for this key (before a reconnect or room switch) can't
  // compact its own reads any more (Q1209). Its blocked reads, including its
  // journal's, are obsolete once newer edits have replaced every pixel and
  // clear it left unsaved; while any of that paint remains, keep them all.
  const newest = new Map();
  for (const [r, { room }] of queued)
    if (room !== selected && r.edit > (newest.get(room) ?? 0))
      newest.set(room, r.edit);
  const obsolete = new Set();
  for (const [room, edit] of newest)
    if (!sphere.holds(room.savedEdit, edit)) obsolete.add(room);
  for (const [r, request] of queued) {
    const { room } = request;
    if (
      (room !== selected && !obsolete.has(room)) ||
      r.edit <= room.savedEdit ||
      r.edit >= latest.edit ||
      retained.has(r)
    )
      continue;
    // Cancel only unstarted counter reads. Count the discarded edit at the
    // successor's own position in the IDB queue, after any intervening peer.
    request.tx?.abort();
    successor.count += request.count;
    request.count = 0;
    unqueue(selected.key, r);
  }
}
function translateReservation(original, offset) {
  return {
    original,
    edit: original.edit + offset,
    ready: original.ready,
    checkpointed: original.checkpointed,
    get sequence() {
      return original.sequence;
    },
    get failed() {
      return original.failed;
    },
  };
}
const revisionOf = (record) => record?.revision ?? record?.sequence ?? 0;
const ageCell = (pixel) =>
  (Math.floor(pixel / W) >> 2) * AW + ((pixel % W) >> 2);

// Keep the last writer of each pixel as runs of [exclusive end, sequence].
// A late encode can then fill its own footprint without undoing newer overlaps.
async function orderFootprint(record, snapshot, stale, current) {
  const { footprint, sequence, cleared } = snapshot;
  // Overlapping snapshots retain each edit's first reservation.
  const sequenceFor = (edit) =>
    snapshot.reservations.find((save) => save.edit >= edit && save.sequence)
      ?.sequence ?? sequence;
  const reset = cleared && sequenceFor(cleared);
  const storedSequence = record?.sequence ?? 0;
  const storedReset = record?.reset ?? 0;
  if (!footprint && !reset) {
    if (!stale && sequence > storedSequence)
      return { order: { writers: Float64Array.of(W * H, sequence) } };
    return { order: null };
  }
  const previous = record?.writers ?? [W * H, storedSequence];
  const previousCaptures = record?.captures;
  const writers = [],
    captures = [];
  const apply = record ? new Uint8Array(W * H) : null;
  const ages = apply ? new Uint32Array(AW * AH) : null;
  const ageWriters = apply ? new Float64Array(AW * AH) : null;
  const ageCaptures = apply ? new Float64Array(AW * AH) : null;
  let needsMerge = stale,
    superseded = false,
    any = false,
    run = 0,
    captureRun = 0,
    lastEdit = -1,
    localWriter,
    localTime;
  let sliceEnd = performance.now() + 8;
  for (let i = 0; i < W * H; i++) {
    if (current && !(i % (2 * W)) && performance.now() >= sliceEnd) {
      // Let input, painting and the restore deadline run during a large scan.
      if (globalThis.scheduler?.postTask)
        await globalThis.scheduler.postTask(() => {}, {
          priority: 'background',
        });
      else await new Promise((resolve) => setTimeout(resolve, 0));
      if (!current()) return { order: null };
      sliceEnd = performance.now() + 8;
    }
    if (i === previous[run]) run += 2;
    if (i === previousCaptures?.[captureRun]) captureRun += 2;
    let writer = previous[run + 1];
    // Older records retain only rounded cell ages. New records keep exact
    // capture milliseconds independently of save reservation/completion order.
    let captured =
      previousCaptures?.[captureRun + 1] ??
      (record?.ages?.[ageCell(i)]
        ? (EPOCH + record.ages[ageCell(i)]) * 1000
        : 0);
    const edit = footprint?.[i] ?? 0;
    if (edit !== lastEdit) {
      localWriter = edit ? sequenceFor(edit) : reset;
      localTime = snapshot.captureTimes?.[edit] ?? 0;
      lastEdit = edit;
    }
    // Clears fence older reservations. Paint otherwise follows capture time;
    // the shared reservation sequence breaks equal-time ties deterministically.
    const take =
      localWriter &&
      (reset > writer ||
        (localWriter > storedReset &&
          (localTime && captured
            ? localTime > captured ||
              (localTime === captured && localWriter > writer)
            : localWriter > writer)));
    if (localWriter && !take) {
      needsMerge = true;
      if (writer !== localWriter || captured !== localTime) superseded = true;
    }
    if (take) {
      writer = localWriter;
      captured = localTime;
      any = true;
      if (apply) apply[i] = 1;
    }
    if (ages && writer) {
      const cell = ageCell(i);
      const age = take ? snapshot.ages[cell] : record.ages[cell];
      const time = captured || (age ? (EPOCH + age) * 1000 : 0);
      if (
        time > ageCaptures[cell] ||
        (time === ageCaptures[cell] && writer > ageWriters[cell])
      ) {
        ageCaptures[cell] = time;
        ageWriters[cell] = writer;
        ages[cell] = age;
      }
    }
    if (writers[writers.length - 1] !== writer) writers.push(i + 1, writer);
    else writers[writers.length - 2] = i + 1;
    if (captures[captures.length - 1] !== captured)
      captures.push(i + 1, captured);
    else captures[captures.length - 2] = i + 1;
  }
  return {
    order: any
      ? {
          writers: Float64Array.from(writers),
          captures: Float64Array.from(captures),
          reset: Math.max(reset, storedReset),
          apply: needsMerge ? apply : null,
          ages,
        }
      : null,
    superseded,
  };
}

async function rebase(record, snapshot, order, sequence, expires, decoded) {
  const merged = decoded ?? createSphere();
  if (record && !decoded)
    await withDeadline(
      merged.unpack(record, () => Date.now() < expires),
      expires,
    );
  checkDeadline(expires);
  // Even when every local pixel loses, adopt the peer image. If it includes
  // recovered paint, flatten that paint into the JPEG before retiring it.
  if (!order)
    return {
      packed: decoded ? await decoded.pack(undefined, expires) : record,
      image: merged.canvas.getContext('2d').getImageData(0, 0, W, H),
    };
  const image = applySnapshot(merged, record, snapshot, order, sequence);
  const packed = await merged.pack(undefined, expires);
  return { packed, image, apply: order.apply };
}

// Apply exactly the pixels owned by these reservations, for both saves and
// reloads. The record's highest sequence alone says nothing about disjoint paint.
function applySnapshot(merged, record, snapshot, order, sequence) {
  const ctx = merged.canvas.getContext('2d');
  const image = ctx.getImageData(0, 0, W, H);
  const pixels = new Uint32Array(image.data.buffer);
  const source = snapshot.canvas.getContext('2d').getImageData(0, 0, W, H);
  const patch = new Uint32Array(source.data.buffer);
  for (let i = 0; i < pixels.length; i++)
    if (order.apply[i]) pixels[i] = patch[i];
  ctx.putImageData(image, 0, 0);
  const base = { ages: merged.ages.slice(), ageOffsets: merged.ageOffsets() };
  merged.setAges(order.ages, chooseOffsets(order.ages, [snapshot, base]));
  if (sequence > (record?.sequence ?? 0)) merged.calib = snapshot.calib;
  return image;
}

// A deferred deadline journals only its dirty runs. Each key belongs to the
// reservation that captured it, so independent tabs cannot replace each
// other's checkpoints. A newer cumulative checkpoint subsumes its older ones.
function captureRuns(sphere, savedEdit) {
  const cleared = sphere.cleared > savedEdit ? sphere.cleared : 0;
  const footprint = sphere.footprint(savedEdit);
  const image = sphere.canvas.getContext('2d').getImageData(0, 0, W, H);
  const pixels = new Uint32Array(image.data.buffer);
  const runs = [];
  for (let i = 0; i < pixels.length;) {
    const start = i++;
    const writer = footprint?.[start] || cleared;
    while (i < pixels.length && (footprint?.[i] || cleared) === writer) i++;
    if (writer) runs.push([start, writer, pixels.slice(start, i)]);
  }
  return {
    runs,
    captureTimes: sphere.captureTimes(footprint),
    ages: sphere.ages.slice(),
    ageOffsets: sphere.ageOffsets(),
    calib: sphere.calib,
    cleared,
    edit: sphere.edit,
  };
}

function checkpointPaint(sphere, selected, onFailure) {
  const latest = reserveEdit(selected, sphere.edit);
  // A newer patch may supersede this reservation before the writer awaits it.
  latest.ready.catch(() => {});
  const patch = captureRuns(sphere, selected.savedEdit);
  selected.deferred = { latest, patch };
  compactReservations(
    sphere,
    selected,
    patch.runs.map(([, edit]) => edit),
    patch.cleared,
    latest,
  );
  selected.deferred.reservations = selected.reservations.slice();
  if (!selected.writingJournal) void persistDeferred(selected, onFailure);
}

async function persistDeferred(selected, onFailure) {
  selected.writingJournal = true;
  try {
    while (selected.deferred) {
      const { latest } = selected.deferred;
      try {
        // Same-store reservation transactions finish in request order. Waiting
        // for the latest also settles its predecessors, including failed ones.
        await latest.ready;
        if (selected.deferred.latest !== latest) continue;
        if (latest.edit <= selected.savedEdit) continue;
        // A newer room for this key canceled the read: newer edits replaced
        // every pixel this journal would have kept (Q1209).
        if (latest.sequence === undefined) continue;
        const { patch, reservations } = selected.deferred;
        latest.checkpointed = true;
        await run('readwrite', (store) => {
          const get = store.get(selected.key);
          get.onsuccess = () => {
            // A late writer cannot resurrect pixels retired by a replacement.
            if (latest.sequence <= (get.result?.reset ?? 0)) return;
            for (const r of reservations)
              if (r.sequence && r.checkpointed && r !== latest)
                store.delete([selected.key, r.sequence]);
            store.put(
              {
                ...patch,
                sequence: latest.sequence,
                reservations: reservations.map(({ edit, sequence }) => ({
                  edit,
                  sequence,
                })),
              },
              [selected.key, latest.sequence],
            );
          };
        });
        for (const r of reservations) if (r !== latest) r.checkpointed = false;
      } catch (error) {
        onFailure(selected, latest.edit, error);
      } finally {
        if (selected.deferred.latest === latest) selected.deferred = null;
      }
    }
  } finally {
    selected.writingJournal = false;
  }
}

// Read the JPEG and checkpoint keys together. Fetch each large patch only when
// ready to apply it. If a key was retired in between, restart from its successor.
async function readRoom(key, includeCheckpoints) {
  let journal;
  const stored = await run('readonly', (store) => {
    if (includeCheckpoints)
      journal = store.getAllKeys(IDBKeyRange.bound([key, 0], [key, Infinity]));
    return store.get(key);
  });
  return { stored, checkpoints: journal?.result ?? [] };
}

// Rebuild the visible room offscreen, using the same per-pixel reservations
// and cell-age rules as a late JPEG. Unrelated peer edits stay in the base.
async function decodeRoom({ stored, checkpoints }, current, onBase) {
  let decoded = createSphere();
  if (stored) await decoded.unpack(stored, current);
  if (!current()) return;
  const revision = revisionOf(stored);
  // Keep the decoded JPEG intact. Replay into a single pixel buffer so that
  // each patch can update its runs without a full canvas readback and upload.
  if (checkpoints.length) await onBase?.({ stored, decoded, checkpoints });
  let image, target;
  for (const key of checkpoints) {
    const patch = await run('readonly', (store) => store.get(key));
    if (!current() || !patch) return;
    const footprint = new Uint32Array(W * H);
    for (const [start, writer, pixels] of patch.runs)
      footprint.fill(writer, start, start + pixels.length);
    const { order } = await orderFootprint(
      stored,
      { ...patch, footprint },
      true,
      current,
    );
    if (!current()) return;
    if (!order) continue;
    if (!image) {
      image = decoded.canvas.getContext('2d').getImageData(0, 0, W, H);
      target = new Uint32Array(image.data.buffer);
    }
    for (const [start, , pixels] of patch.runs) {
      if (!order.apply) target.set(pixels, start);
      else
        for (let i = 0; i < pixels.length; i++)
          if (order.apply[start + i]) target[start + i] = pixels[i];
    }
    const ages = order.ages ?? patch.ages;
    stored = {
      ages,
      ageOffsets: chooseOffsets(ages, [patch, stored]),
      calib:
        patch.sequence > (stored?.sequence ?? 0) ? patch.calib : stored?.calib,
      sequence: Math.max(stored?.sequence ?? 0, patch.sequence),
      writers: order.writers,
      captures: order.captures,
      reset: order.reset,
      revision,
    };
  }
  if (image) {
    if (onBase) {
      decoded = createSphere();
      restoreAlpha(image, stored.ages);
    }
    decoded.canvas.getContext('2d').putImageData(image, 0, 0);
    decoded.setAges(stored.ages, stored.ageOffsets);
    decoded.calib = stored.calib;
  }
  return { stored, decoded, checkpoints };
}

// Reloads in this page wait for its pending encodes and writes.
const saves = new Map();
const SAVE_WAIT_MS = 3000;
const ENCODE_WAIT_MS = 30000;
async function encodeJpeg(canvas, quality) {
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', quality),
  );
  if (!(blob instanceof Blob) || !blob.size || blob.type !== 'image/jpeg')
    throw new Error('Sphere JPEG encode failed.');
  return blob;
}
const imageTimeout = () =>
  new DOMException('Sphere image operation timed out.', 'TimeoutError');
function checkDeadline(expires) {
  if (Date.now() >= expires) throw imageTimeout();
}
// One absolute deadline covers reservation, JPEGs, decodes and revision retries.
async function withDeadline(operation, expires = Date.now() + ENCODE_WAIT_MS) {
  let timer;
  try {
    return await Promise.race([
      operation.then((value) => {
        checkDeadline(expires);
        return value;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(imageTimeout()),
          Math.max(0, expires - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// Keep one frozen canvas per bridge, for at most the two most recent rooms.
const fallbacks = new Map();
const MAX_FALLBACK_ROOMS = 2;
let captureOrder = 0;
function retainFallback(key, snapshot) {
  if (
    !snapshot.canvas ||
    fallbacks.get(key)?.captureOrder > snapshot.captureOrder
  )
    return;
  fallbacks.delete(key);
  fallbacks.set(key, snapshot);
  if (fallbacks.size > MAX_FALLBACK_ROOMS)
    fallbacks.delete(fallbacks.keys().next().value);
}
function waitForSaves(key) {
  const pending = saves.get(key);
  const waiting = [...(pending ?? [])];
  return {
    pending: waiting.length > 0,
    done: Promise.all(waiting.map((entry) => entry.done)),
    expire() {
      if (!waiting.some((entry) => pending.has(entry))) return;
      console.warn('Sphere reload timed out waiting for a pending save.');
      for (const entry of waiting) {
        if (!pending.has(entry)) continue;
        // The pending set is in capture order. Retain its newest snapshot.
        retainFallback(key, entry.snapshot);
        entry.releaseReload();
      }
    },
  };
}
// The revision advances on every commit, including a late save that contributes
// only disjoint pixels and therefore leaves the highest reservation unchanged.
async function commitSnapshot(key, snapshot, packed, expires) {
  const { sequence, base } = snapshot;
  for (;;) {
    checkDeadline(expires);
    const records = await withDeadline(
      readRoom(key, snapshot.recovered && !snapshot.cleared),
      expires,
    );
    const recovery = records.checkpoints.length
      ? await withDeadline(
          decodeRoom(records, () => Date.now() < expires),
          expires,
        )
      : null;
    if (records.checkpoints.length && !recovery) continue;
    const stored = recovery?.stored ?? records.stored;
    const revision = revisionOf(stored);
    // A preceding local merge can advance the base while leaving later paint
    // on the canvas. Its deadline may predate a writer already in that base.
    const olderEdits = snapshot.reservations[0]?.sequence < stored?.sequence;
    const { order, superseded } = await orderFootprint(
      stored,
      snapshot,
      revision !== base || olderEdits || !!recovery,
    );
    const retire = [
      ...snapshot.reservations
        .filter((r) => r.checkpointed && r.sequence)
        .map((r) => [key, r.sequence]),
      ...records.checkpoints,
    ];
    const writeJpeg = !!(order || recovery);
    if (!writeJpeg && !olderEdits && !retire.length && !superseded) return null;
    const merged =
      !order || order.apply
        ? await rebase(
            stored,
            snapshot,
            order,
            sequence,
            expires,
            recovery?.decoded,
          )
        : null;
    if (!writeJpeg && !retire.length) return { revision, merged };
    let committed = false;
    await withDeadline(
      run('readwrite', (store) => {
        const get = store.get(key);
        get.onsuccess = () => {
          // The transaction may have queued behind another tab past expiry.
          if (Date.now() >= expires || revisionOf(get.result) !== revision)
            return;
          if (writeJpeg)
            store.put(
              {
                ...(merged?.packed ?? packed),
                sequence: Math.max(sequence, stored?.sequence ?? 0),
                revision: revision + 1,
                writers: order?.writers ?? stored.writers,
                captures: order?.captures ?? stored?.captures,
                reset: order?.reset ?? stored?.reset,
              },
              key,
            );
          if (writeJpeg && snapshot.cleared && order?.reset)
            store.delete(IDBKeyRange.bound([key, 0], [key, order.reset]));
          for (const checkpoint of retire) store.delete(checkpoint);
          committed = true;
        };
      }),
      expires,
    );
    if (committed)
      return { revision: writeJpeg ? revision + 1 : revision, merged };
  }
}
export function keep(sphere) {
  let room,
    timer = 0,
    deadline = 0,
    waiting,
    journalRetry = false,
    retryAvailable = false,
    seenRestores = sphere.restores;
  const cancel = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    deadline = 0;
    waiting?.afterSave.delete(autosave);
    waiting = null;
  };
  function waitForEncoder() {
    waiting = saves.get(room?.key)?.values().next().value;
    waiting?.afterSave.add(autosave);
    return waiting;
  }
  function checkpointFailed(selected, edit, error) {
    console.warn('Sphere checkpoint skipped:', error?.message ?? error);
    if (
      journalRetry &&
      room === selected &&
      sphere.edit === edit &&
      edit > selected.savedEdit &&
      waiting
    ) {
      journalRetry = false;
      clearTimeout(timer);
      timer = setTimeout(autosave, QUIET);
    }
  }
  function autosave() {
    cancel();
    if (!room?.key || !sphere.painted || sphere.edit <= room.savedEdit) return;
    // A deadline passed. Take one snapshot of the latest paint as soon as the
    // room's current write settles, even if its reload wait already timed out.
    if (waitForEncoder()) {
      try {
        checkpointPaint(sphere, room, checkpointFailed);
      } catch (error) {
        checkpointFailed(room, sphere.edit, error);
      }
    } else return save(true);
  }
  function retryAfterQuiet(snapshot) {
    retryAvailable = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      snapshot.retryOnRestore = false;
      autosave();
    }, QUIET);
  }
  const save = async (automatic = false) => {
    cancel();
    if (!room?.key || !sphere.painted) return;
    const selected = room;
    const expires = Date.now() + ENCODE_WAIT_MS;
    const { key: savedKey, revision: base, savedEdit } = selected;
    const edit = sphere.edit;
    const footprint = sphere.footprint(savedEdit);
    let pending = saves.get(savedKey);
    if (!pending) {
      pending = new Set();
      saves.set(savedKey, pending);
    }
    let releaseReload;
    const cleared = sphere.cleared > savedEdit ? sphere.cleared : 0;
    // An edit keeps its first reservation across pending saves and failed
    // attempts, including an expired rebase. Keep boundaries, not failed canvases.
    const reservation = reserveEdit(selected, edit);
    compactReservations(sphere, selected, footprint, cleared, reservation);
    const mayRetry = retryAvailable;
    const snapshot = {
      captureOrder: ++captureOrder,
      get sequence() {
        return reservation.sequence;
      },
      base,
      recovered: selected.recovered,
      savedEdit,
      footprint,
      captureTimes: sphere.captureTimes(footprint),
      edit,
      cleared,
      reservations: selected.reservations.slice(),
    };
    const entry = {
      snapshot,
      done: new Promise((resolve) => (releaseReload = resolve)),
      releaseReload,
      afterSave: new Set(),
    };
    pending.add(entry);
    try {
      // Keep the room busy through the encode even if the reservation fails first.
      const [reserved, encoding] = await Promise.allSettled([
        withDeadline(reservation.ready, expires),
        withDeadline(
          sphere.pack((data) => Object.assign(snapshot, data), expires),
          expires,
        ),
      ]);
      if (encoding.status === 'rejected') {
        if (
          encoding.reason?.name === 'TimeoutError' &&
          edit > selected.savedEdit
        ) {
          snapshot.retryOnRestore = mayRetry;
          retainFallback(savedKey, snapshot);
        }
        throw encoding.reason;
      }
      if (reserved.status === 'rejected') throw reserved.reason;
      const packed = encoding.value;
      const commit = await commitSnapshot(savedKey, snapshot, packed, expires);
      if (edit >= selected.savedEdit) {
        selected.savedEdit = edit;
        selected.recovered = false;
        selected.reservations = selected.reservations.filter(
          (r) => r.edit > edit,
        );
        if (commit) {
          if (commit.merged && room === selected)
            sphere.adoptMerge(commit.merged, snapshot);
          selected.revision = commit.revision;
        }
      }
      if (snapshot.sequence >= fallbacks.get(savedKey)?.sequence)
        fallbacks.delete(savedKey);
      return true;
    } catch (error) {
      console.warn('Sphere save skipped:', error?.message ?? error);
      // New paint already has a timer or a coalesced save. For the last quiet
      // edit, give storage one more chance without waiting for another paint.
      if (
        (automatic || snapshot.retryOnRestore) &&
        room === selected &&
        retryAvailable &&
        !deadline &&
        !waiting
      )
        retryAfterQuiet(snapshot);
      return false;
    } finally {
      pending.delete(entry);
      if (!pending.size) saves.delete(savedKey);
      releaseReload();
      for (const resume of entry.afterSave) resume();
    }
  };
  sphere.onChange((reason) => {
    if (reason === 'merge') return;
    // Restore refreshes the view, but must not queue a write of old data (Q817).
    // Listeners run in subscription order, so one that subscribed before this
    // keeper can paint during a restore before the keeper sees it. Clean up on
    // the first notification after the restore began, never after that paint
    // has armed its own timers (Q1548).
    if (sphere.restores !== seenRestores) {
      seenRestores = sphere.restores;
      journalRetry = false;
      retryAvailable = false;
      cancel();
    }
    if (reason === 'restore') return;
    journalRetry = reason === 'paint';
    if (reason !== 'paint') {
      retryAvailable = false;
      return cancel();
    }
    retryAvailable = true;
    // Drain promptly if the encoder frees up before either timer fires.
    if (!waiting) waitForEncoder();
    // Each paint restarts the quiet timer; continuous Stills (every second)
    // would postpone it forever, so the first unsaved paint also sets a ceiling.
    clearTimeout(timer);
    timer = setTimeout(autosave, QUIET);
    deadline ||= setTimeout(autosave, MAX_DIRTY);
  });
  return {
    get calibrationSequence() {
      return room?.calibrationSequence ?? 0;
    },
    async use(
      k,
      selected = () => true,
      onCalibration = () => {},
      onReplayDone = () => {},
    ) {
      cancel();
      retryAvailable = false;
      const selectedRoom = {
        key: k,
        revision: 0,
        savedEdit: sphere.edit,
        reservations: [],
      };
      room = selectedRoom;
      const restoreEdit = sphere.edit;
      const current = () => room === selectedRoom && selected();
      const expires = performance.now() + SAVE_WAIT_MS;
      let available = null,
        restoring = true,
        released = false,
        timeout;
      const waiting = waitForSaves(k);
      let finishWait;
      const foregroundDone = new Promise((resolve) => (finishWait = resolve));
      const expire = () => {
        if (!restoring) return;
        restoring = false;
        waiting.expire();
        finishWait();
      };
      const unchanged = () => current() && sphere.edit === restoreEdit;
      const active = () =>
        restoring && performance.now() < expires && unchanged();
      let shownBase;
      async function show(available, snapshot) {
        const stored = available?.stored;
        let p = available && {
          ...stored,
          canvas: available.decoded.canvas,
          maskedCanvas: true,
        };
        let restoredSnapshot = false;
        if (snapshot) {
          const { order } = await orderFootprint(stored, snapshot, true);
          if (!unchanged()) return;
          if (!stored || order) {
            restoredSnapshot = true;
            if (stored && order.apply) {
              applySnapshot(
                available.decoded,
                stored,
                snapshot,
                order,
                snapshot.sequence,
              );
              p = {
                canvas: available.decoded.canvas,
                ages: available.decoded.ages,
                ageOffsets: available.decoded.ageOffsets(),
                calib: available.decoded.calib,
              };
            } else p = snapshot;
          }
        }
        if (p) {
          // Canvas restoration is synchronous; all potentially stalled work above
          // has already spent its one shared budget.
          let restoredEdit;
          await sphere.unpack(p, current, (edit) => {
            selectedRoom.revision = stored
              ? revisionOf(stored)
              : (snapshot?.base ?? 0);
            selectedRoom.savedEdit = edit;
            selectedRoom.recovered = !!available?.checkpoints.length;
            selectedRoom.calibrationSequence = stored?.sequence ?? 0;
            if (restoredSnapshot && (snapshot.footprint || snapshot.cleared)) {
              const offset = edit - snapshot.savedEdit;
              sphere.markFootprint(snapshot, offset);
              selectedRoom.reservations = snapshot.reservations.map((r) =>
                translateReservation(r, offset),
              );
            }
            restoredEdit = sphere.edit;
          });
          if (!current()) return;
          // A reconnect cancels the quiet timer. Transfer the unused retry
          // with the expired snapshot, unless a restore listener edited it.
          if (
            restoredSnapshot &&
            snapshot.retryOnRestore &&
            sphere.edit === restoredEdit
          )
            retryAfterQuiet(snapshot);
        }
        return p?.calib ?? null;
      }
      // Settles once use() has shown its result, so a late refresh can't race it.
      let settle;
      const settled = new Promise((resolve) => (settle = resolve));
      const load = async (refresh = false) => {
        // Once a readable base is on screen, the same replay may finish after
        // use() returns. Room switches, edits and saves fence that late result.
        let replayRevision;
        // The refresh after waited-for saves may also land after the budget: a
        // save that commits late must not leave its pre-save read final (Q1294).
        const late = () =>
          refresh &&
          !restoring &&
          unchanged() &&
          !saves.get(k)?.size &&
          !fallbacks.has(k);
        const replayCurrent = () => {
          if (performance.now() >= expires) expire();
          if (replayRevision !== undefined)
            return (
              unchanged() &&
              selectedRoom.recovered &&
              selectedRoom.revision === replayRevision
            );
          return active() || late();
        };
        // Show a late refresh only after use() has shown its own result, and
        // only if it is newer than what is on screen.
        const showLate = async (base) => {
          await settled;
          if (!late() || revisionOf(base.stored) <= selectedRoom.revision)
            return false;
          const calibration = await show(base);
          if (unchanged() && calibration)
            onCalibration(calibration, selectedRoom.calibrationSequence);
          return true;
        };
        do {
          const records = await readRoom(k, true);
          if (
            (!records.stored && !records.checkpoints.length) ||
            !replayCurrent()
          )
            return;
          const result = await decodeRoom(
            records,
            replayCurrent,
            async (base) => {
              // A late base must not change what use() itself shows.
              if (active()) {
                selectedRoom.recovered = true;
                if (base.stored) available = base;
              }
              if (!saves.get(k)?.size && !fallbacks.has(k)) {
                if (!active()) {
                  if (base.stored && (await showLate(base)))
                    replayRevision = revisionOf(base.stored);
                  return;
                }
                replayRevision = revisionOf(base.stored);
                if (base.stored) {
                  shownBase = base;
                  await show(base);
                }
              }
            },
          );
          if (!result) continue; // A peer may have compacted a listed key.
          if (replayRevision === undefined && late()) await showLate(result);
          else if (replayCurrent()) {
            available = result;
            if (released) {
              const calibration = await show(result);
              if (unchanged() && calibration)
                onCalibration(calibration, selectedRoom.calibrationSequence);
            }
          }
          return;
        } while (replayCurrent());
      };
      // Start a read now so a blocked save can still use already available disk
      // data. After saves settle, refresh it within the SAME elapsed-time budget.
      const reading = load().catch(() => {});
      const loading = (async () => {
        await waiting.done;
        if (!active()) return;
        await reading;
        if (waiting.pending && active()) await load(true);
      })();
      // The foreground save wait can expire while the independent journal
      // read is still replaying. Painting remains provisional until both end.
      Promise.allSettled([reading, loading]).then(() => {
        if (current()) onReplayDone();
      });
      try {
        timeout = setTimeout(expire, Math.max(0, expires - performance.now()));
        await Promise.race([loading, foregroundDone]);
      } catch {
        /* use whatever was available before the deadline */
      } finally {
        restoring = false;
        released = true;
        clearTimeout(timeout);
      }
      const shown = (() => {
        if (!current() || sphere.edit !== restoreEdit) return;
        const snapshot = fallbacks.get(k);
        if (available === shownBase && !snapshot) return sphere.calib;
        return show(available, snapshot);
      })();
      settle(Promise.resolve(shown).catch(() => {}));
      return shown;
    },
    save,
    // Save unsaved paint now, before the sphere is cleared for another room.
    // The snapshot is taken before this returns, so the clear can follow at once.
    checkpoint() {
      if (room?.key && sphere.painted && sphere.edit > room.savedEdit)
        return save(true);
    },
  };
}

export const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
// A download: the painted part (the measured range plus half a lens each side) as a JPEG, or the whole
// 2:1 sphere. Stale areas are exported at full color (the dimming is only on screen).
export async function exportPanorama(sphere, limits, full) {
  const c = sphere.calib;
  let box = null;
  if (!full && c && limits) {
    const dp = c.panDegPerUnit,
      dt = c.tiltDegPerUnit;
    box = {
      yaw0: Math.max(-180, limits.panMin * dp - c.fovH / 2),
      yaw1: Math.min(180, limits.panMax * dp + c.fovH / 2),
      pitch0: Math.max(-90, limits.tiltMin * dt - c.fovV / 2),
      pitch1: Math.min(90, limits.tiltMax * dt + c.fovV / 2),
    };
  }
  const cv = sphere.crop(box);
  const blob = await withDeadline(encodeJpeg(cv, 0.92));
  return {
    blob,
    name: `ghostjack-panorama-${stamp()}${full ? '-360' : ''}.jpg`,
  };
}
