import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import autoprefixer from 'autoprefixer';
import fs from 'node:fs';
import path from 'node:path';

const input = path.resolve('public/css/dashboard.css');
const output = path.resolve('public/css/tailwind.min.css');

const processor = postcss([tailwindcss(), autoprefixer()]);
const css = fs.readFileSync(input, 'utf8');

const { css: result } = await processor.process(css, {
  from: input,
  to: output,
  map: false,
});

fs.writeFileSync(output, result);
console.log(`Wrote ${output} (${(Buffer.byteLength(result) / 1024).toFixed(1)} KB)`);
