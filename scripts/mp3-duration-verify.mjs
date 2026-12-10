// Verify the in-process MP3 duration parser against ffprobe across the codec
// variants the TTS providers can produce (MPEG1 44.1k stereo, MPEG2 24/22.05/16k mono).
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ff = require('@ffmpeg-installer/ffmpeg');
const ffprobe = require('@ffprobe-installer/ffprobe');
const ffmpegPath = typeof ff === 'string' ? ff : ff.path;
const ffprobePath = ffprobe.path || 'ffprobe';

const { ReelVideoRenderer } = await import('../dist/services/renderer/reel.js');
const renderer = Object.create(ReelVideoRenderer.prototype);

const combos = [
  { label: '48k mono 24k (EdgeTTS shape)', ar: '24000', ac: '1', b: '48k' },
  { label: '32k mono 22.05k', ar: '22050', ac: '1', b: '32k' },
  { label: '48k mono 16k', ar: '16000', ac: '1', b: '48k' },
  { label: '64k stereo 44.1k (MPEG1)', ar: '44100', ac: '2', b: '64k' },
  { label: '128k stereo 44.1k (MPEG1)', ar: '44100', ac: '2', b: '128k' },
];

let allOk = true;
for (const c of combos) {
  const out = path.join(process.env.TEMP || '/tmp', `mp3verify_${Date.now()}_${c.label.replace(/\W+/g, '_')}.mp3`);
  const gen = spawnSync(
    ffmpegPath,
    ['-y', '-f', 'lavfi', '-i', 'sine=f=440:d=30', '-ar', c.ar, '-ac', c.ac, '-b:a', c.b, '-codec:a', 'libmp3lame', out],
    { stdio: 'pipe' }
  );
  if (gen.status !== 0) {
    console.log(`${c.label}: ffmpeg gen failed — ${gen.stderr.toString().slice(-200)}`);
    allOk = false;
    continue;
  }
  const probed = parseFloat(
    spawnSync(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', out], {
      timeout: 5000,
    }).stdout.toString().trim()
  );
  const buf = fs.readFileSync(out);
  const parsed = renderer.getMp3DurationSeconds(buf);
  const ok = parsed > 0 && Math.abs(parsed - probed) < 0.05;
  if (!ok) allOk = false;
  console.log(
    `${c.label}\n  ffprobe=${probed}s  parser=${parsed.toFixed(3)}s  bytes/4800 last-resort=${(buf.length / 4800).toFixed(2)}s  ${ok ? 'OK' : 'MISMATCH'}`
  );
  fs.unlinkSync(out);
}
console.log(allOk ? '\nALL MATCH ffprobe' : '\nFAILURES PRESENT');
process.exit(allOk ? 0 : 1);
