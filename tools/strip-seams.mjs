// Runs inside the browser on the level jitter fixture. Its neutral reference
// patch crosses every cut near the bottom, clear of the matching band.
export function seamStats(canvas = globalThis.gjStrip()) {
  const { width, height } = canvas;
  const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const mid = height >> 1;
  const luma = (x, y) => {
    const i = (y * width + x) * 4;
    return (pixels[i] * 77 + pixels[i + 1] * 150 + pixels[i + 2] * 29) / 256;
  };
  // The synthetic equatorial disks are red or yellow. Their 0.6-degree
  // white rim and JPEG transition extend up to seven columns past the color.
  const landmarkAt = (x) => {
    const i = (mid * width + x) * 4;
    return pixels[i] > 150 && pixels[i + 2] < 70;
  };
  const heights = [],
    patch = [];
  let missed = 0,
    expected = 0,
    coverage = true,
    lastDetection = -1,
    longestGap = 0;
  for (let x = 0; x < width; x++) {
    // Check each 64-column window including both ends. At the equator
    // the red/yellow landmarks and their white rims obscure the grid.
    let landmark = false;
    for (let xx = Math.max(0, x - 7); xx <= Math.min(width - 1, x + 7); xx++) {
      if (landmarkAt(xx)) {
        landmark = true;
        break;
      }
    }
    const meridian = luma(x, mid - 40) < 60 && luma(x, mid + 40) < 60;
    if (!landmark && !meridian) {
      expected++;
      let best = Infinity,
        by = mid;
      for (let y = mid - 30; y < mid + 30; y++) {
        let sum = 0;
        for (let k = -2; k <= 2; k++) sum += luma(x, y + k);
        if (sum < best) {
          best = sum;
          by = y;
        }
      }
      if (best / 5 < 45) {
        heights.push(by);
        longestGap = Math.max(longestGap, x - lastDetection - 1);
        lastDetection = x;
      } else missed++;
    }
    if ((x + 1) % 64 === 0 || x === width - 1) {
      if (missed > Math.max(2, expected * 0.1)) coverage = false;
      expected = missed = 0;
    }
    patch.push(luma(x, height - 30));
  }
  longestGap = Math.max(longestGap, width - lastDetection - 1);
  heights.sort((a, b) => a - b);
  const median = heights[heights.length >> 1];
  const deviation = heights.reduce(
    (max, y) => Math.max(max, Math.abs(y - median)),
    0,
  );
  // Compare every column, including feathered boundaries and strip interiors,
  // to the same row reference. Allow the transient from smoothing an exposure step.
  const brightnessError = patch.reduce(
    (max, value) => Math.max(max, Math.abs(value - patch[0])),
    0,
  );
  return {
    // The widest equatorial landmark (including its rim) spans 9.2 degrees,
    // under 100 columns at the fixture's center-of-lens scale.
    coverage: coverage && heights.length > width / 2 && longestGap <= 100,
    straight: deviation <= 2,
    brightness: brightnessError <= 13,
    detected: heights.length,
    longestGap,
    deviation,
    brightnessError,
  };
}
