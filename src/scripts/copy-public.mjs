import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root,'public'), {recursive:true});
await cp(path.join(root,'client','dist'), path.join(root,'public'), {recursive:true});
console.log('Prepared Vercel CDN assets in public/.');
