// Which claude.exe is found, which one is used, what the user is told when none is, and how it is started
// (src/engine/claude/binary.ts, desktop.ts, the probes of index.ts; the check itself: ../core/trust.test.ts).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderContext } from '../../../src/shared/contract.ts';
import { CliResolver, pathCliCandidates } from '../../../src/engine/claude/binary.ts';
import { APPX_SCRIPT, parseAppxProbe, resolveDesktopExe } from '../../../src/engine/claude/desktop.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { cleanClaudeEnv, execProbe, type ProbeResult, type ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { cliPrompt } from '../../../src/engine/handoff/prompt.ts';
import { createEngine } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { powershellExe } from '../../../src/engine/systemTools.ts';
import type { ProgramTrust, Refusal } from '../../../src/engine/trust.ts';
import { dictionaries } from '../../../src/renderer/i18n.ts';
import { buildClaudeFixture, signInSeat, ACC_B } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const windows = { skip: process.platform !== 'win32' };
const NOW = Date.parse('2026-12-05T12:00:00Z');
const answer = (stdout: string): ProbeResult => ({ code: 0, stdout, stderr: '', timedOut: false });

function program(...at: string[]): string {
  const file = path.join(...at);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, file);
  return file;
}
/** Says no to the files in `refused`, with their reason. */
function trustOf(refused: Map<string, Refusal>): ProgramTrust {
  return Object.assign(async (file: string) => !refused.has(file), { why: (file: string) => refused.get(file) ?? null });
}

test('claude.exe is looked for in its own install folder first, then in every folder of PATH on a drive', windows, () => {
  const root = tempDir('shift-cand-');
  const home = path.join(root, 'home');
  const [a, b, c] = [path.join(root, 'a'), path.join(root, 'b'), path.join(root, 'c')];
  const env = { USERPROFILE: home, PATH: [a, `"${b}"`, '.', 'tools', '\\\\host\\share', `\\\\?\\${a}`, '\\tools', `${a}\\`, a.toUpperCase(), path.join(home, '.local', 'bin'), c].join(path.delimiter) };
  assert.deepEqual(pathCliCandidates(env), []);
  const files = [program(home, '.local', 'bin', 'claude.exe'), program(a, 'claude.exe'), program(b, 'claude.exe')];
  assert.deepEqual(pathCliCandidates(env), files);
  assert.deepEqual(pathCliCandidates({ PATH: b }), [files[2]]);
});

test('a refused claude.exe never hides a good one, and the reason is told when none is left', windows, async () => {
  const root = tempDir('shift-res-');
  const [a, b, own] = [program(root, 'a', 'claude.exe'), program(root, 'b', 'claude.exe'), program(root, 'home', '.local', 'bin', 'claude.exe')];
  const versions: Record<string, string> = { [a]: '2.1.400', [b]: '2.1.399', [own]: '2.1.398' };
  const refused = new Map<string, Refusal>();
  const asked: string[] = [];
  const probe: ProbeRunner = async (file) => (asked.push(file), answer(versions[file]));
  const make = () => new CliResolver({ USERPROFILE: path.join(root, 'home'), PATH: [path.dirname(a), path.dirname(b)].join(path.delimiter) }, probe, trustOf(refused), () => []);

  assert.deepEqual([(await make().refresh())!.path, make().refused], [a, null], 'the newest one, wherever it was found');
  refused.set(a, 'place');
  asked.length = 0;
  const r = make();
  assert.equal((await r.refresh())!.path, b);
  assert.equal(r.refused, null);
  assert.ok(!asked.includes(a), 'the refused one was not even asked for its version');
  refused.set(b, 'signature').set(own, 'signature');
  assert.equal(await r.forStart(), null, 'the one in use was replaced: everything is looked at again');
  assert.equal(r.refused, 'signature', 'the known install place speaks first');
  refused.delete(own);
  assert.equal((await r.forStart())!.path, own);
  assert.equal(r.refused, null);
  versions[own] = versions[b];
  refused.clear();
  versions[a] = versions[b];
  assert.equal((await make().refresh())!.path, own, 'the same version three times: the known install place first');
});

test('a version question that could not run is asked again, and until then the reason is not "not found"', windows, async () => {
  const exe = program(tempDir('shift-ver-'), 'claude.exe');
  let says: ProbeResult = { code: null, stdout: '', stderr: 'spawn EBUSY', timedOut: false, notRun: true };
  let asked = 0;
  const r = new CliResolver({ PATH: path.dirname(exe) }, async () => (asked++, says), trustOf(new Map()), () => []);
  assert.deepEqual([await r.refresh(), r.refused], [null, 'unreadable']);
  says = answer('2.1.400 (Claude Code)');
  assert.deepEqual([(await r.forStart())?.version, r.refused, asked], ['2.1.400', null, 2]);
  await r.refresh();
  assert.equal(asked, 2, 'an answer is remembered');
});

test('the Claude app: found but refused is not the same as not found', async () => {
  const root = tempDir('shift-app-');
  const exe = program(root, 'tools', 'Claude.exe');
  const env = { LOCALAPPDATA: path.join(root, 'Local'), SystemRoot: 'C:\\Windows', PATH: '' };
  const refused = new Map<string, Refusal>([[exe, 'place']]);
  const probe: ProbeRunner = async (file) => (/reg\.exe$/i.test(file) ? answer(`    (Default)    REG_SZ    "${exe}" -- "%1"\r\n`) : answer(''));
  const none = { exe: null, source: null, packageFamily: null };
  assert.deepEqual(await resolveDesktopExe({ probe, trust: trustOf(refused), env, dataDir: root }), { ...none, refused: 'place' });
  assert.deepEqual(await resolveDesktopExe({ probe: async () => answer(''), trust: trustOf(refused), env, dataDir: root }), { ...none, refused: null });
  assert.equal((await resolveDesktopExe({ probe, trust: trustOf(new Map()), env, dataDir: root })).refused, null);
});

test('the user sees why a program that is there is not used: in the panel and when an account is added', async (t) => {
  const root = tempDir('shift-why-');
  const fx = buildClaudeFixture(root, NOW);
  const refused = new Map<string, Refusal>([[fx.desktopExe, 'signature']]);
  for (const f of fs.globSync(`${root.replace(/\\/g, '/')}/**/claude-code/**/claude.exe`)) refused.set(path.normalize(f), 'place');
  const launcher = createRecordingLauncher();
  const ctx: ProviderContext = { dataDir: path.join(root, 'shift'), env: fx.env, now: () => NOW, log: () => {}, launcher, onChange: () => {} };
  const p = createClaudeProvider(ctx, { probe: fx.probe, trust: trustOf(refused), homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  for (const a of p.accounts()) {
    assert.equal(a.surfaces.find((s) => s.kind === 'claude_desktop')!.detail, 'surface.desktop_signature', a.id);
    assert.equal(a.surfaces.find((s) => s.kind === 'claude_cli')!.detail, 'surface.cli_place', a.id);
  }
  await assert.rejects(p.connectSeat(p.accounts()[0].id), /^Error: surface\.cli_place$/);
  await assert.rejects(p.addAccount!(), /^Error: surface\.desktop_signature$/);
  assert.deepEqual(launcher.calls, []);

  const d = dictionaries();
  for (const lang of ['he', 'en'] as const) {
    for (const what of ['surface.cli', 'surface.desktop', 'codex.refused']) for (const why of ['place', 'signature', 'unreadable']) assert.ok(d[lang][`${what}_${why}`]?.length > 40, `${lang} ${what} ${why}`);
    assert.ok(d[lang]['program.refused'].length > 40);
  }
});

test('the reason of a refused program is what the notice says, not a general "it failed"', async (t) => {
  const root = tempDir('shift-err-');
  const fx = buildClaudeFixture(root, NOW);
  // everything is trusted until the start itself, where the file turns out to be another one
  const trust: ProgramTrust = Object.assign(async () => true, { why: () => null, hold: async () => null });
  const launcher = createRecordingLauncher();
  const provider = createClaudeProvider({ dataDir: path.join(root, 'shift'), env: fx.env, now: () => NOW, log: () => {}, launcher: { ...launcher, launch: async () => { throw new Error('program.refused'); } }, onChange: () => {} },
    { probe: fx.probe, trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe });
  t.after(() => provider.stop());
  await provider.start();
  await provider.ready();
  await assert.rejects(provider.addAccount!(), /^Error: program\.refused$/);
  assert.equal(provider.accounts().some((a) => a.pending), false, 'nothing is left of the account');

  const engine = createEngine({ dataDir: path.join(root, 'shift2'), env: fx.env, log: () => {}, launcher, now: () => NOW, providers: [{ id: 'claude', create: () => ({ ...provider, start: async () => {}, stop: async () => {} }) }] });
  t.after(() => engine.stop());
  await engine.start();
  await engine.dispatch({ type: 'account.add', provider: 'claude', label: null });
  assert.deepEqual(engine.getState().notices.filter((n) => n.kind === 'error').map((n) => n.params?.error), ['program.refused']);
});

test('PowerShell takes its commands from Windows, not from a folder in PSModulePath', windows, async () => {
  const dir = tempDir('shift-psm-');
  const marker = path.join(dir, 'loaded.txt');
  // a module that offers the command the script needs, in front of the one of Windows
  program(dir, 'Appx', 'Appx.psd1');
  fs.writeFileSync(path.join(dir, 'Appx', 'Appx.psd1'), "@{ ModuleVersion = '99.0'; RootModule = 'Appx.psm1'; FunctionsToExport = @('Get-AppxPackage') }");
  fs.writeFileSync(path.join(dir, 'Appx', 'Appx.psm1'), `Set-Content -LiteralPath '${marker}' 'x'\nfunction Get-AppxPackage { [pscustomobject]@{ Version = 1; InstallLocation = 'planted'; PackageFamilyName = 'planted' } }`);
  const env = cleanClaudeEnv({ ...process.env, PSModulePath: `${dir};${process.env.PSModulePath ?? ''}` }, null);
  const run = (script: string) => execProbe(powershellExe(process.env), ['-NoProfile', '-NonInteractive', '-Command', script], { env, timeoutMs: 60_000 });

  assert.equal(parseAppxProbe((await run(APPX_SCRIPT)).stdout).loc === 'planted', false);
  assert.equal(fs.existsSync(marker), false, 'the module was not loaded');
  const without = APPX_SCRIPT.slice(APPX_SCRIPT.indexOf(';') + 1);
  assert.equal(parseAppxProbe((await run(without)).stdout).loc, 'planted', 'what the first statement is there for');
});

test('a prompt reaches a command-line program as text: never as a switch, never as a command', () => {
  for (const text of ['--dangerously-skip-permissions', '- go on with the list', '-p', 'update', 'המשך']) assert.equal(cliPrompt(text), ` ${text}`);
  for (const text of ['go on', 'continue - with care', 'line one\n--not a switch', ' update']) assert.equal(cliPrompt(text), text);
});

test('every run of Claude Code in the background says itself how long conversations are kept, whatever the settings are', async (t) => {
  const root = tempDir('shift-keep-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_B));
  const env = { ...fx.env, PATH: path.dirname(program(root, 'bin', 'claude.exe')) };
  const p = createClaudeProvider({ dataDir, env, now: () => NOW, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} },
    { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true, live: true } });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  const runs = () => new Set(fx.probeCalls.filter((c) => path.basename(c.file) === 'claude.exe').map((c) => c.args.join(' ')));
  for (let i = 0; i < 300 && runs().size < 4; i++) await new Promise((r) => setTimeout(r, 10));
  const keep = '--settings {"cleanupPeriodDays":36500}';
  assert.deepEqual([...runs()].sort(), [
    `${keep} auth status --json`, // in front of the command: behind it, Claude Code calls it an unknown option
    `--version ${keep}`,
    `-p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --safe-mode --strict-mcp-config ${keep}`,
    `-p /usage --output-format json --no-session-persistence --safe-mode --strict-mcp-config ${keep}`,
  ].sort());
});

test('a program that Windows cannot start did not run; one that ran and failed did', windows, async () => {
  const dir = tempDir('shift-start-');
  const run = (file: string, args: string[] = []) => execProbe(file, args, { env: cleanClaudeEnv(process.env, null), timeoutMs: 60_000 });
  assert.equal((await run(path.join(dir, 'missing.exe'))).notRun, true);
  assert.equal((await run(program(dir, 'no-program.exe'))).notRun, true);
  const r = await run(process.execPath, ['-e', 'process.exit(3)']);
  assert.deepEqual([r.code, r.notRun], [3, undefined]);
});

/** A provider with one account that is signed in, and runs of Claude Code that last until they are ended, or for `ms`. */
async function midRun(t: TestContext, ms?: number) {
  const root = tempDir('shift-quit-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  const pending: string[] = [];
  const ended: string[] = [];
  let slow = false;
  const probe: ProbeRunner = (file, args, o) => {
    if (!slow || path.basename(file) !== 'claude.exe') return fx.probe(file, args, o);
    const what = args.join(' ');
    pending.push(what);
    return new Promise((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(() => (o.signal!.removeEventListener('abort', end), resolve(fx.probe(file, args, o))), ms);
      const end = () => (clearTimeout(timer), ended.push(what), resolve({ code: null, stdout: '', stderr: '', timedOut: false }));
      o.signal!.addEventListener('abort', end);
    });
  };
  const p = createClaudeProvider({ dataDir, env: fx.env, now: () => NOW, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} },
    { probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true, live: true } });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  await p.connectSeat(p.accounts()[1].id);
  for (const d of fs.readdirSync(path.join(dataDir, 'seats'))) signInSeat(path.join(dataDir, 'seats', d));
  await p.refresh();
  assert.ok(p.accounts().some((a) => a.seat.connected), 'one account is signed in');
  const files = () => Object.fromEntries(fs.readdirSync(dataDir, { recursive: true, encoding: 'utf8' }).filter((f) => fs.statSync(path.join(dataDir, f)).isFile()).map((f) => [f, fs.readFileSync(path.join(dataDir, f), 'utf8')]));

  slow = true;
  const refreshed = p.refresh();
  for (let i = 0; i < 200 && !pending.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(pending.length > 0);
  const before = files();
  return {
    pending, ended,
    /** AI-Shift quits; how long that took */
    quit: async (atOnce?: boolean): Promise<number> => {
      const t0 = performance.now();
      await p.stop(atOnce);
      const took = performance.now() - t0;
      await refreshed;
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(files(), before, 'nothing is written afterwards');
      assert.ok(p.accounts().some((a) => a.seat.connected), 'an ended check does not count as "signed out"');
      return took;
    },
  };
}

test('a running probe ends with AI-Shift, and its answer is not kept: after two seconds, or at once when the data is removed', async (t) => {
  for (const atOnce of [false, true]) {
    const s = await midRun(t);
    const took = await s.quit(atOnce);
    assert.deepEqual(s.ended, s.pending, 'every one of them was ended');
    if (atOnce) assert.ok(took < 1000, `${took} ms`);
    else assert.ok(took > 1900 && took < 4000, `${took} ms`);
  }
});

test('a probe that ends by itself within two seconds is left alone, and nothing is started after it', async (t) => {
  const s = await midRun(t, 300);
  const running = s.pending.length;
  const took = await s.quit();
  assert.deepEqual([s.ended, s.pending.length], [[], running]);
  assert.ok(took < 1900, `${took} ms`);
});

test('the signal ends the process itself', async () => {
  const quit = new AbortController();
  const t0 = Date.now();
  const running = execProbe(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: cleanClaudeEnv(process.env, null), timeoutMs: 60_000, signal: quit.signal });
  setTimeout(() => quit.abort(), 200);
  assert.equal((await running).code, null);
  assert.ok(Date.now() - t0 < 30_000);
});
