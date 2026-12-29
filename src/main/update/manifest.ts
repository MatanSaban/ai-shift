// The manifest of an update: `update.json`, a small file in every release on GitHub. It says which version there is,
// and exactly which bytes the installer of that version has.
//
//   { "signed": "<a JSON text>", "signature": "<base64, 64 bytes>" }
//
// The signature (Ed25519) covers the bytes of the text `signed`. Nothing in that text is looked at before the signature
// verified against one of the keys that are built into the app (keys.ts). The key it is made with is not on GitHub:
// whoever gets into the account there can hold updates back, and cannot make AI-Shift install anything. The installer
// is not signed for Windows, so this signature is the only gate.
//
// Pure, unit-tested. scripts/release.mjs reads what it has signed with the same `readManifest`.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { UpdateFailure } from '../../shared/ui-bridge.ts';

/** The most that a manifest may have, in bytes. */
export const MAX_MANIFEST = 16 * 1024;
/** The most that an installer may have, whatever a manifest says. */
export const MAX_INSTALLER = 300 * 1024 * 1024;

export const FORMAT = 'update-1';
const SIGNATURE_BYTES = 64;
/** Three numbers and nothing else: no `v`, no suffix, no leading zero. */
const VERSION = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const SHA512 = /^[0-9a-f]{128}$/;

/** A step of an update that did not work. `failure` = what the user gets to read; the message goes to the log. */
export class UpdateError extends Error {
  failure: UpdateFailure;
  constructor(failure: UpdateFailure, message: string) {
    super(message);
    this.failure = failure;
  }
}

const refused = (why: string): UpdateError => new UpdateError('refused', why);

export interface Manifest {
  version: string;
  /** name of the installer file in the release */
  file: string;
  /** of that file, in bytes */
  size: number;
  /** of that file, in lower case hex */
  sha512: string;
}

/** The running app: whom the update has to be for, and what it has to be newer than. */
export interface Wanted {
  app: string;
  installerName: string;
  version: string;
}

export const isVersion = (text: unknown): text is string => typeof text === 'string' && VERSION.test(text);

/** Compared number by number (0.10.0 is newer than 0.9.0). What is not a version on either side is never newer. */
export function isNewer(version: string, than: string): boolean {
  const [a, b] = [VERSION.exec(version), VERSION.exec(than)];
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  return false;
}

/** An Ed25519 public key from its text (SPKI DER in base64); null = the text is none. */
export function publicKey(text: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/** Did one of `keys` sign exactly these bytes? The text of a signature is taken in one spelling only. */
function isSigned(bytes: Buffer, signature: string, keys: readonly string[]): boolean {
  const sig = Buffer.from(signature, 'base64');
  if (sig.length !== SIGNATURE_BYTES || sig.toString('base64') !== signature) return false;
  return keys.some((text) => {
    const key = publicKey(text);
    return key !== null && verify(null, bytes, key, sig);
  });
}

/** A JSON object; null = the bytes are none. */
function objectOf(bytes: Buffer): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(bytes.toString('utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * What a manifest offers to the running app; null = nothing newer than what runs. Throws an `UpdateError` ('refused')
 * for everything that is not a manifest for this app with a valid signature.
 */
export function readManifest(raw: Buffer, keys: readonly string[], want: Wanted): Manifest | null {
  if (raw.length > MAX_MANIFEST) throw refused('longer than a manifest may be');
  const box = objectOf(raw);
  if (typeof box?.signed !== 'string' || typeof box.signature !== 'string') throw refused('not a manifest');
  const signed = Buffer.from(box.signed, 'utf8');
  if (!isSigned(signed, box.signature, keys)) throw refused('no valid signature');

  // From here on: the words of whoever holds the key. They are read out of the very bytes that were verified.
  const m = objectOf(signed);
  if (m?.format !== FORMAT) throw refused('a format this version does not know');
  if (m.app !== want.app) throw refused('signed for another app');
  if (!isVersion(m.version)) throw refused('not a version');
  if (m.file !== `${want.installerName}-${m.version}.exe`) throw refused('not the name of the installer');
  if (typeof m.size !== 'number' || !Number.isInteger(m.size) || m.size < 1 || m.size > MAX_INSTALLER) throw refused('not the size of an installer');
  if (typeof m.sha512 !== 'string' || !SHA512.test(m.sha512)) throw refused('not a hash');
  return isNewer(m.version, want.version) ? { version: m.version, file: m.file, size: m.size, sha512: m.sha512 } : null;
}
