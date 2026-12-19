// One configurable root for bridge captures and offline camera fixtures.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CAPTURE_DIR = process.env.GJ_CAPTURE_DIR
  ? resolve(process.env.GJ_CAPTURE_DIR)
  : join(dirname(fileURLToPath(import.meta.url)), '..', 'captures');
// Everything here belongs to an in-memory agent request and can be recovered
// after any restart, including a crash during transcription.
export const AGENT_MEDIA_DIR = join(CAPTURE_DIR, 'agent-media');
