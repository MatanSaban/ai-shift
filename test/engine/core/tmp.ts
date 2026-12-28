// Temp folders for the core / Claude suites: every folder made through tempDir() in this test
// process is removed again when the file's tests end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const made: string[] = [];

export function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}

after(() => {
  for (const d of made.splice(0)) {
    // only exact paths this process got from mkdtempSync, directly under the OS temp folder
    if (path.dirname(d) !== os.tmpdir() || !path.basename(d).startsWith('shift-')) continue;
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* busy: left behind */ }
  }
});
