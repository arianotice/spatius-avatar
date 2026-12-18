import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const name of ['index.html', 'voice-check.html']) {
  const html = await fs.readFile(path.join(root, 'public', name), 'utf8');
  for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"?#]+)/g)) {
    await fs.access(path.join(root, 'public', match[1]));
  }
}
await fs.access(path.join(root, 'public/santa-portrait.png'));
for (const name of ['01-resolution.wav', '02-reason.wav', '03-packaging.wav']) await fs.access(path.join(root, 'public/check-audio', name));
console.log('Verified prebuilt client assets for the Vercel CDN.');
