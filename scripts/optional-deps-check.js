#!/usr/bin/env node
// Graceful check for native/optional deps (Render, Vercel, shared hosting).
// Prints diagnostics only; NEVER exits non-zero (postinstall appends `|| true`).
// Invoked by: npm install  ->  postinstall: node scripts/optional-deps-check.js || true
//
// NOTE: the project is `"type": "module"`, so this file runs as ESM. We use
// node:module's createRequire to get a CJS require() that resolves node_modules
// from this file's location — same technique as src/services/renderer/reel.ts.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function ok(dep) {
  console.info(`[deps] ${dep}: OK`);
}
function warn(dep, why) {
  console.warn(`[deps] ${dep}: ${why} — canvas/B-roll rendering will degrade gracefully.`);
}

// 1) sharp — image processing (poster/B-roll frames). Prebuilt linux-x64 via npm.
try {
  require('sharp');
  ok('sharp');
} catch (e) {
  warn('sharp', `not loadable (${e.message})`);
}

// 2) @napi-rs/canvas — poster rendering. Prebuilt .node shipped as npm optional dep.
try {
  require('@napi-rs/canvas');
  ok('@napi-rs/canvas');
} catch (e) {
  warn('@napi-rs/canvas', `not loadable (${e.message})`);
}

// 3) FFmpeg binary path — same resolution strategy as src/services/renderer/reel.ts.
// The @ffmpeg-installer/ffmpeg package may resolve to a plain path string or to an
// object like { path, version, url }; normalize both.
try {
  const mod = require('@ffmpeg-installer/ffmpeg');
  const ffmpegPath = mod && typeof mod === 'object' && mod.path ? mod.path : mod;
  console.info(`[deps] ffmpeg: ${ffmpegPath}`);
} catch (e) {
  warn('ffmpeg', `installer not resolvable (${e.message}); will fall back to system ffmpeg on PATH`);
}

// 4) FFprobe binary path — reel.ts probes voiceover duration with it. On Render the
// @ffprobe-installer/linux-x64 binary must be present; otherwise voice duration
// degrades to in-process MP3/WAV header parsing (still exact, but log it if missing).
try {
  const mod = require('@ffprobe-installer/ffprobe');
  const ffprobePath = mod && typeof mod === 'object' && mod.path ? mod.path : mod;
  console.info(`[deps] ffprobe: ${ffprobePath}`);
} catch (e) {
  warn('ffprobe', `installer not resolvable (${e.message}); reel.ts falls back to in-process MP3/WAV header parsing`);
}

console.info('[deps] optional-deps check complete (non-fatal).');
