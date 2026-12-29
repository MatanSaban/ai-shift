// Makes the key that signs the updates of AI-Shift (src/main/update/manifest.ts). Run once, by whoever publishes the
// releases, in a terminal window of their own:
//
//   node scripts/release-key.mjs [--key <file>] [--no-passphrase]
//
// The default place is %USERPROFILE%\.ai-shift-release\update-key.pem. The file is readable for this Windows user
// only, and what is printed is the public half, a line for RELEASE_KEYS in src/main/update/keys.ts.
//
// Whoever has the key and can publish a release can run a program on every PC that takes the update. So:
// - it never lies in a repository, where one careless `git add` would publish it: such a place is refused;
// - it is locked with a passphrase that is typed here and nowhere else, not in a chat, a file or a variable. Node
//   locks the file with few rounds (PBKDF2, 2048), too few for a short passphrase: take a generated one out of a
//   password manager, six random words or 24 characters;
// - it is never written over. The installed copies take only updates of a key that they know.
import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { system32 } from '../src/engine/systemTools.ts';
import { ROOT } from './build-env.mjs';

export const KEY_FILE = join(homedir(), '.ai-shift-release', 'update-key.pem');
const SHORTEST = 20;

/**
 * One line from whoever sits there. `secret`: a person in a terminal window is asked and nothing else, and what is
 * typed is not shown. Rejects when the question is called off (Ctrl+C) or nobody can answer.
 */
export function ask(question, { secret = false, input = process.stdin, output = process.stdout } = {}) {
  if (secret && !input.isTTY) throw new Error('a passphrase is typed by a person in a terminal window (in PowerShell: Git Bash is none for Node)');
  return new Promise((ok, fail) => {
    const nowhere = new Writable({ write: (_piece, _encoding, done) => done() });
    const line = createInterface({ input, output: secret ? nowhere : output, terminal: secret || undefined, historySize: 0 });
    line.on('close', () => {
      if (secret) output.write('\n');
      fail(new Error('called off')); // after an answer this changes nothing
    });
    if (secret) output.write(question);
    line.question(secret ? '' : question, (text) => {
      ok(text);
      line.close();
    });
  });
}

/** The public half as it stands in RELEASE_KEYS. */
export const publicHalf = (key) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');

/** Reads a key file; `ask` is called only when the file is locked. No error says anything about what is in it. */
export async function openKey(file, passphraseFrom) {
  if (!existsSync(file)) throw new Error(`there is no key in ${file} (scripts/release-key.mjs makes one)`);
  const pem = readFileSync(file, 'utf8');
  const locked = /^-+BEGIN ENCRYPTED /m.test(pem);
  const passphrase = locked ? await passphraseFrom('Passphrase of the key (it is not shown): ') : undefined;
  let key;
  try {
    key = createPrivateKey({ key: pem, passphrase });
  } catch {
    throw new Error(locked ? 'the key does not open with this passphrase' : `${file} holds no key that can be read`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${file} holds another kind of key, not an Ed25519 one`);
  return { key, locked };
}

/** Is this place in a repository, this one or any other? As it is written, and where it really is. */
export function inRepository(file) {
  const below = (dir) => existsSync(join(dir, '.git')) || relative(realpathSync(ROOT), dir) === '' || (dirname(dir) !== dir && below(dirname(dir)));
  let there = resolve(file);
  while (!existsSync(there)) there = dirname(there);
  return below(dirname(resolve(file))) || below(realpathSync(there));
}

/** Takes every right to a file away but those of the signed-in Windows user. */
export function onlyMine(file) {
  const tool = (name, ...args) => {
    const r = spawnSync(system32(process.env, name), args, { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`${name} did not work (${r.error?.message ?? r.status})`);
    return r.stdout;
  };
  const id = /S-1-[\d-]+/.exec(tool('whoami.exe', '/user', '/fo', 'csv', '/nh'))?.[0];
  if (!id) throw new Error('Windows did not say who is signed in');
  tool('icacls.exe', file, '/inheritance:r', '/grant:r', `*${id}:F`);
}

/** Makes a key, writes it to a new file and reads it again. Returns the public half. When a step fails there is no file. */
export async function newKey({ file = KEY_FILE, locked = true, passphraseFrom = (question) => ask(question, { secret: true }), protect = onlyMine, say = console.log }) {
  if (inRepository(file)) throw new Error(`${file} is in a repository: a key there is one "git add" away from everybody`);
  if (existsSync(file)) throw new Error(`there is a key already in ${file}. It is not written over: installed copies take only updates of a key that they know`);
  let passphrase = '';
  if (locked) {
    passphrase = await passphraseFrom('Passphrase for the new key (it is not shown): ');
    if (passphrase.length < SHORTEST) throw new Error(`too short: at least ${SHORTEST} characters, better a generated one from a password manager. Nothing was written`);
    if (passphrase !== (await passphraseFrom('The same once more: '))) throw new Error('the two are not the same. Nothing was written');
  } else say('WARNING: this key has no passphrase. Whoever can read the file can sign an update, a program that runs as you too.');

  const { privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(file), { recursive: true });
  const at = openSync(file, 'wx', 0o600); // only a new file
  try {
    try {
      protect(file); // before there is anything in it
      writeFileSync(at, privateKey.export({ type: 'pkcs8', format: 'pem', ...(locked && { cipher: 'aes-256-cbc', passphrase }) }));
    } finally {
      closeSync(at);
    }
    const half = publicHalf(privateKey);
    if (publicHalf((await openKey(file, async () => passphrase)).key) !== half) throw new Error('the file does not hold the key that was written');
    say(`The key is in ${file}, readable for you only.`);
    say(`Its public half, a line for RELEASE_KEYS in src/main/update/keys.ts:\n\n  '${half}',\n`);
    say(`Keep a copy of the file in a password manager${locked ? ', and the passphrase in another entry' : ''}. When it is lost, and no spare key is in the list, installed copies can never be updated again.`);
    return half;
  } catch (e) {
    rmSync(file, { force: true });
    throw e;
  }
}

/** Was this file started, and not imported? */
export const isStarted = (file) => !!process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(file);

/** `--name value` and `--name` out of a command line; anything else throws. */
export function readOptions(args, { values = [], switches = [] }) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    if (switches.includes(args[i])) o[args[i]] = true;
    else if (values.includes(args[i]) && args[i + 1] && !args[i + 1].startsWith('--')) o[args[i]] = args[++i];
    else throw new Error(values.includes(args[i]) ? `${args[i]} needs a value` : `unknown argument ${args[i]}`);
  }
  return o;
}

if (isStarted(import.meta.filename)) {
  try {
    const o = readOptions(process.argv.slice(2), { values: ['--key'], switches: ['--no-passphrase'] });
    await newKey({ file: resolve(o['--key'] ?? KEY_FILE), locked: !o['--no-passphrase'] });
  } catch (e) {
    console.error(`release-key: ${e.message}`);
    process.exitCode = 1;
  }
}
