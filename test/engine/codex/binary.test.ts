import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexBinaryResolver, installFromPath, resolveCodexInstall } from '../../../src/engine/codex/binary.ts';
import type { ResolverFs } from '../../../src/engine/codex/binary.ts';
import type { ProgramTrust, Refusal } from '../../../src/engine/trust.ts';

const LOCAL = 'D:\\Home\\demo\\AppData\\Local';
const ALIASES = `${LOCAL}\\Microsoft\\WindowsApps`;
const PKG = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.100.200.0_x64__2p2nqsd0c76g0';

function fakeFs(tree: { dirs: Record<string, string[]>; links: Record<string, string>; files: Set<string>; texts?: Record<string, string> }): ResolverFs {
  return {
    readdir: async (p) => {
      const d = tree.dirs[p];
      if (!d) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return d;
    },
    readlink: async (p) => {
      const t = tree.links[p];
      if (!t) throw new Error('EINVAL');
      return t;
    },
    isFile: async (p) => tree.files.has(p),
    readText: async (p) => {
      const t = tree.texts?.[p];
      if (t === undefined) throw new Error('ENOENT');
      return t;
    },
  };
}

test('installFromPath splits a package path', () => {
  assert.deepEqual(installFromPath(`${PKG}\\app\\ChatGPT.exe`), {
    exe: `${PKG}\\app\\resources\\codex.exe`,
    installDir: PKG,
    version: '26.100.200.0',
    packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
    appUserModelId: 'OpenAI.Codex_2p2nqsd0c76g0!App',
    asarPath: `${PKG}\\app\\resources\\app.asar`,
  });
  assert.equal(installFromPath('C:\\tools\\codex.exe'), null);
});

test('resolves through the App Execution Alias; ignores the PrimaryRuntime package', async () => {
  const fs = fakeFs({
    dirs: {
      [ALIASES]: ['OpenAI.Codex_2p2nqsd0c76g0', 'OpenAI.CodexPrimaryRuntime.v26-200-300-0_3k8sg7r9htsxt', 'python.exe'],
      [`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0`]: ['codex-chrome-native-host.exe', 'chatgpt-desktop.exe'],
    },
    links: { [`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe`]: `${PKG}\\app\\ChatGPT.exe` },
    files: new Set([`${PKG}\\app\\resources\\codex.exe`]),
  });
  const r = await resolveCodexInstall({ LOCALAPPDATA: LOCAL }, fs);
  assert.equal(r?.via, 'alias');
  assert.equal(r?.exe, `${PKG}\\app\\resources\\codex.exe`);
  assert.equal(r?.version, '26.100.200.0');
});

test('env override wins; config.toml CODEX_CLI_PATH is the last resort; none = null', async () => {
  const exe = `${PKG}\\app\\resources\\codex.exe`;
  const base = { dirs: { [ALIASES]: [] as string[] }, links: {}, files: new Set([exe, 'D:\\x\\codex.exe']) };
  const a = await resolveCodexInstall({ LOCALAPPDATA: LOCAL, SHIFT_CODEX_EXE: 'D:\\x\\codex.exe' }, fakeFs(base));
  assert.equal(a?.via, 'env');
  assert.equal(a?.exe, 'D:\\x\\codex.exe');
  assert.equal(a?.appUserModelId, null);
  const toml = `[mcp_servers.node_repl.env]\nCODEX_CLI_PATH = '${exe}'\n`;
  const b = await resolveCodexInstall({ LOCALAPPDATA: LOCAL, USERPROFILE: 'D:\\Home\\demo' }, fakeFs({ ...base, texts: { 'D:\\Home\\demo\\.codex\\config.toml': toml } }));
  assert.equal(b?.via, 'config');
  assert.equal(b?.version, '26.100.200.0');
  const c = await resolveCodexInstall({ LOCALAPPDATA: LOCAL, USERPROFILE: 'D:\\Home\\demo' }, fakeFs({ dirs: {}, links: {}, files: new Set() }));
  assert.equal(c, null);
});

test('an app that was found and refused is not "not installed": the resolver keeps the reason', async () => {
  const exe = `${PKG}\\app\\resources\\codex.exe`;
  const fs = fakeFs({
    dirs: { [ALIASES]: ['OpenAI.Codex_2p2nqsd0c76g0'], [`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0`]: ['chatgpt-desktop.exe'] },
    links: { [`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe`]: `${PKG}\\app\\ChatGPT.exe` },
    files: new Set([exe]),
  });
  let ok = false;
  const trust: ProgramTrust = Object.assign(async () => ok, { why: (): Refusal => 'place' });
  const r = new CodexBinaryResolver({ LOCALAPPDATA: LOCAL }, fs, trust);
  assert.deepEqual([await r.get(), r.refused], [null, 'place']);
  ok = true;
  assert.equal((await r.get())?.exe, exe);
  assert.equal(r.refused, null);
  const none = new CodexBinaryResolver({ LOCALAPPDATA: LOCAL }, fakeFs({ dirs: {}, links: {}, files: new Set() }), trust);
  assert.deepEqual([await none.get(), none.refused], [null, null]);
});

test('resolver caches and re-resolves after the app updated', async () => {
  const PKG2 = PKG.replace('26.100.200.0', '26.200.1.0');
  const tree = {
    dirs: {
      [ALIASES]: ['OpenAI.Codex_2p2nqsd0c76g0'],
      [`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0`]: ['chatgpt-desktop.exe'],
    },
    links: { [`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe`]: `${PKG}\\app\\ChatGPT.exe` } as Record<string, string>,
    files: new Set([`${PKG}\\app\\resources\\codex.exe`]),
  };
  let readlinks = 0;
  const fs = fakeFs(tree);
  const counting: ResolverFs = { ...fs, readlink: async (p) => { readlinks++; return fs.readlink(p); } };
  const r = new CodexBinaryResolver({ LOCALAPPDATA: LOCAL }, counting);
  assert.equal((await r.get())?.version, '26.100.200.0');
  await r.get();
  assert.equal(readlinks, 1, 'cached');
  // update: old folder gone, alias points at the new one
  tree.files.clear();
  tree.files.add(`${PKG2}\\app\\resources\\codex.exe`);
  tree.links[`${ALIASES}\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe`] = `${PKG2}\\app\\ChatGPT.exe`;
  assert.equal((await r.get())?.version, '26.200.1.0');
  r.invalidate();
  assert.equal(r.current(), null);
});
