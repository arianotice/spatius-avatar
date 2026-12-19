// Git deployments build from the repository root. The manual CLI flow uses src/.
import { cp } from 'node:fs/promises';
import '../src/scripts/check-public.mjs';

await cp('src/public', 'public', { recursive: true });
