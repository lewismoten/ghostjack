import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCrop, validSavedShots } from '../web/saved-shots.js';
import { parseCrop as mediaCrop } from '../src/media.mjs';

test('Q1091 saved crops reject unusable rectangles and accept frame boundaries', () => {
  const shot = (crop) => [{ name: 'View', pan: 0, tilt: 0, crop }];
  for (const crop of [
    [0, 0, 0, 1],
    [0, 0, -0.1, 1],
    [-0.1, 0, 0.5, 1],
  ])
    assert.equal(validSavedShots(shot(crop)), false);
  const boundary = [0.5, 0, 0.5, 1];
  assert.equal(validSavedShots(shot(boundary)), true);
  assert.deepEqual(parseCrop(boundary), boundary);
  assert.deepEqual(mediaCrop(boundary), boundary);
  assert.equal(mediaCrop([0, 0, 0, 1]), null);
  assert.equal(mediaCrop([0, 0, -0.1, 1]), null);
});
