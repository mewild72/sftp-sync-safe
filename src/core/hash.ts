import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export function sha256Buffer(b: Buffer | string): string {
  return createHash('sha256').update(b).digest('hex');
}

export function sha256File(abs: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(abs);
    s.on('error', reject);
    s.on('data', (chunk) => h.update(chunk));
    s.on('end', () => resolve(h.digest('hex')));
  });
}
