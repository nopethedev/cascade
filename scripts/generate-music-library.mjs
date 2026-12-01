import fs from 'node:fs';
import { ensureLibrary, libraryDir } from '../src/music/library.js';

const items = ensureLibrary();
console.log(`Generated ${items.length} samples in ${libraryDir()}`);
let total = 0;
for (const item of items) {
  const size = fs.statSync(item.file).size;
  total += size;
  console.log(`  ${item.id.padEnd(24)} ${String(item.duration).padStart(6)}s  ${(size / 1024).toFixed(0)} KB`);
}
console.log(`Total ${(total / 1024 / 1024).toFixed(1)} MB`);
