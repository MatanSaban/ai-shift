// An archive as scripts/asar.mjs reads it, for the tests that need a packaged app.

/** A small app.asar: { path: text }. */
export function asar(files) {
  const root = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [file, text] of Object.entries(files)) {
    const names = file.split('/');
    let dir = root;
    for (const n of names.slice(0, -1)) dir = dir.files[n] ??= { files: {} };
    dir.files[names.at(-1)] = { size: Buffer.byteLength(text), offset: String(offset) };
    offset += Buffer.byteLength(text);
    bodies.push(Buffer.from(text));
  }
  const header = Buffer.from(JSON.stringify(root));
  return Buffer.concat([Buffer.from(Uint32Array.of(4, header.length + 8, header.length + 4, header.length).buffer), header, ...bodies]);
}
