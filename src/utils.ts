import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

/**
 * Ensure a directory exists, creating parent directories as needed.
 */
export async function ensureDir(dir: string): Promise<void> {
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
}
