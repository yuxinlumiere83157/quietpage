import { execFile } from 'node:child_process';
import { copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BINARY = process.platform === 'win32' ? 'domain-compiler.exe' : 'domain-compiler';

/**
 * Builds the domain compiler and copies it into `dir`; returns the path of the copy.
 * Test files run in parallel, and a cargo call from another file can replace the binary in
 * target/debug even when nothing changed, so it can be missing for a moment.
 */
export async function buildCompiler(dir) {
  await execFileAsync('cargo', ['build', '--quiet', '--locked', '-p', 'domain-compiler'], {
    cwd: REPO_ROOT,
    env: { ...process.env, CARGO_NET_OFFLINE: 'true' },
    windowsHide: true,
  });
  const copy = join(dir, BINARY);
  for (let attempt = 1; ; attempt++) {
    try {
      await copyFile(resolve(REPO_ROOT, 'target', 'debug', BINARY), copy);
      return copy;
    } catch (error) {
      if (attempt === 5 || !['ENOENT', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      await delay(100 * attempt);
    }
  }
}
