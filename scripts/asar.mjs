// Reads an asar archive (scripts/dist.mjs, scripts/check-clean.mjs). Layout: two little-endian size words,
// the length of the header text, the header (JSON), then the files one after the other.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * headerSha256: what Electron compares with the value inside the exe before it loads anything.
 * entries: every file, { path, size, unpacked, link, read() }; an unpacked file lies in <archive>.unpacked.
 */
export function readAsar(file) {
  const buf = readFileSync(file);
  if (buf.length < 16 || buf.readUInt32LE(0) !== 4) throw new Error('not an asar archive');
  const start = 8 + buf.readUInt32LE(4);
  const header = buf.subarray(16, 16 + buf.readUInt32LE(12));
  const entries = [];
  const walk = (dir, prefix) => {
    for (const [name, e] of Object.entries(dir.files)) {
      const path = prefix + name;
      if (e.files) walk(e, `${path}/`);
      else {
        const at = start + Number(e.offset);
        entries.push({ path, size: e.size ?? 0, unpacked: !!e.unpacked, link: e.link ?? null, read: () => buf.subarray(at, at + e.size) });
      }
    }
  };
  walk(JSON.parse(header.toString('utf8')), '');
  return { headerSha256: createHash('sha256').update(header).digest('hex'), entries };
}
