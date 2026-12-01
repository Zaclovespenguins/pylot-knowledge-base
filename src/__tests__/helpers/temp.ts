import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Fresh empty directory under the OS temp dir, e.g. for a test's MEMORY_DIR. */
export async function makeTempDir(prefix = 'kb-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Recursively deletes a directory made by `makeTempDir`; refuses paths outside the OS temp dir. */
export async function removeTempDir(dir: string | undefined): Promise<void> {
  if (!dir) return;
  const root = path.resolve(os.tmpdir());
  const target = path.resolve(dir);
  if (!target.startsWith(root + path.sep)) {
    throw new Error(`removeTempDir: refusing to delete ${target}, which is outside ${root}`);
  }
  await fs.rm(target, { recursive: true, force: true });
}
