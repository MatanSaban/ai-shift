// `require` for native modules (koffi) that works both in the CommonJS main
// bundle and under `node --test` (ESM, Node type stripping).
import { createRequire } from 'node:module';

declare const require: NodeJS.Require | undefined;

export function nodeRequire(id: string): any {
  const req = typeof require === 'function' ? require : createRequire(import.meta.url);
  return req(id);
}
