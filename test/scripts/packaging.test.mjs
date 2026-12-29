// What scripts/after-pack.mjs and installer/installer.nsh promise about the packaged app and its uninstaller.
// The built package itself is checked at the end of scripts/dist.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FuseV1Options } from '@electron/fuses';
import { tempDir } from '../engine/core/tmp.ts';
import { FUSES, installerScript } from '../../scripts/after-pack.mjs';
import { ROOT } from '../../scripts/build-env.mjs';
import { releaseProblem } from '../../scripts/release-gate.mjs';
import { EXIT } from '../../src/main/commands.ts';
import { INSTALLER_ARGS } from '../../src/main/update/install.ts';
import { makeT } from '../../src/renderer/i18n.ts';
import { brandOf, PUBLISHER_PLACEHOLDER } from '../../src/shared/brand.ts';

const put = (dir, file) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), 'x');
};

/** The commands of installer.nsh, one per line, and what a macro of a script holds. */
const installer = fs.readFileSync(path.join(ROOT, 'installer', 'installer.nsh'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith(';'));
const macro = (lines, name) => {
  const from = lines.findIndex((l) => l.startsWith('!macro ') && l.split(' ')[1] === name);
  return lines.slice(from + 1, lines.indexOf('!macroend', from)).map((l) => l.trim());
};

test('the uninstaller gets every file by name, and a folder only after what is in it', () => {
  const dir = tempDir('shift-pack-');
  for (const f of ['AI-Shift.exe', 'locales/he.pak', 'resources/app.asar', 'resources/app.asar.unpacked/node_modules/@x/y.node']) put(dir, f);
  const lines = installerScript(dir, brandOf('release')).split('\r\n');
  const commands = macro(lines, 'removeInstalledFiles');
  assert.deepEqual(commands.filter((l) => l.startsWith('Delete')).sort(), [
    'Delete "$INSTDIR\\AI-Shift.exe"',
    'Delete "$INSTDIR\\locales\\he.pak"',
    'Delete "$INSTDIR\\resources\\app.asar"',
    'Delete "$INSTDIR\\resources\\app.asar.unpacked\\node_modules\\@x\\y.node"',
  ]);
  assert.deepEqual(commands.filter((l) => l.startsWith('RMDir')), [
    'RMDir "$INSTDIR\\locales"',
    'RMDir "$INSTDIR\\resources\\app.asar.unpacked\\node_modules\\@x"',
    'RMDir "$INSTDIR\\resources\\app.asar.unpacked\\node_modules"',
    'RMDir "$INSTDIR\\resources\\app.asar.unpacked"',
    'RMDir "$INSTDIR\\resources"',
  ]);
  assert.equal(commands.length, 9, 'nothing but Delete and RMDir');
  const [first, ...names] = macro(lines, 'isInstalledName');
  assert.equal(first, 'StrCpy ${ANSWER} 0');
  assert.deepEqual(names.sort(), ['AI-Shift.exe', 'locales', 'resources'].map((n) => `\${IfThen} "\${NAME}" == "${n}" \${|} StrCpy \${ANSWER} 1 \${|}`), 'what an installation that was cut off can leave in the folder');
});

test('the installer gets every name from src/shared/brand.ts, one set per channel', () => {
  const dir = tempDir('shift-pack-');
  put(dir, 'x.exe');
  for (const channel of ['release', 'test']) {
    const b = brandOf(channel);
    assert.deepEqual(installerScript(dir, b).split('\r\n').filter((l) => l.startsWith('!define ')), [
      `!define SHORTCUT "${b.shortcut}"`, `!define LOGIN_ITEM "${b.loginItem}"`, `!define DATA_FOLDER "${b.dataFolder}"`, `!define CLAUDE_PROFILE "${b.claudeProfile}"`,
      `!define CONTINUE_PLUGIN "${b.continuePlugin}"`, `!define HOOK_FOLDER "${b.packageName} hook"`, `!define SETTINGS_COPY "settings.json.before-${b.packageName}"`,
    ]);
  }
  for (const l of installer) assert.doesNotMatch(l, /shift/i);
});

test('a link or a name that NSIS would read as something else stops the build', () => {
  const linked = tempDir('shift-pack-');
  fs.symlinkSync(tempDir('shift-pack-target-'), path.join(linked, 'locales'), 'junction');
  assert.throws(() => installerScript(linked, brandOf('test')), /a link in the package/);
  for (const name of ['a$b.txt', "it's.txt", 'a;b.txt']) {
    const dir = tempDir('shift-pack-');
    put(dir, name);
    assert.throws(() => installerScript(dir, brandOf('test')), /cannot hold/, name);
  }
});

test('the installer script has no recursive delete, kills nothing and never names the data folder in a delete', () => {
  for (const l of installer) {
    assert.doesNotMatch(l, /RMDir\s+\/r|\/REBOOTOK|taskkill|KILL_PROCESS|Stop-Process|cmd\.exe|powershell/i);
    if (/^(Delete|RMDir)\b/.test(l)) assert.doesNotMatch(l, /DATA_FOLDER|DATA_DIR|\*/, l);
  }
});

test('the installer starts no program without the proof that it is ours', () => {
  const starts = installer.filter((l) => /\b(nsExec::|ExecDos::|Exec|ExecWait|ExecShell|ExecShellWait|CreateProcess)/.test(l));
  assert.deepEqual(starts, [`nsExec::Exec /TIMEOUT=\${TIMEOUT} '"\${APP_EXE}" \${SWITCH}'`, '${StdUtils.ExecShellAsUser} $0 "${APP_EXE}" "open" ""']);
  const proof = ['!insertmacro isOurs $R0 "${APP_EXE}"', '${If} $R0 == 1'];
  assert.deepEqual(macro(installer, 'callApp').slice(0, 3), [...proof, starts[0]]);
  assert.deepEqual(macro(installer, 'startAgain'), ['${If} ${isForceRun}', ...proof, starts[1], '${EndIf}', '${EndIf}']);
  assert.ok(macro(installer, 'isOurs').some((l) => l.includes('"${APP_ID}"')), 'by the app id, not by a name');
  assert.deepEqual(macro(installer, 'customInit'), ['!insertmacro refuseDeleteAppData', '!insertmacro refuseWrongFolder', '!insertmacro refuseForeignFolder']);
});

test('an update that gives up after it asked AI-Shift to quit starts it again; nothing else does, and no uninstaller', () => {
  assert.equal(installer.filter((l) => l === '!insertmacro startAgain').length, 2, 'here, and in customUnInstallCheck');
  const body = macro(installer, 'customCheckAppRunning');
  const at = body.indexOf('!insertmacro startAgain');
  assert.deepEqual(body.slice(at - 2, at + 4), [
    'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY askToQuit',
    '!ifndef BUILD_UNINSTALLER', '!insertmacro startAgain', '!endif', '!insertmacro giveUp', 'notRunning:',
  ]);
  assert.ok(body.indexOf('!insertmacro callApp "--quit" 40000') < at, 'only after it was asked to quit');
  // what the updater starts it with, and what the installer looks for (electron-builder makes ${isForceRun} of it)
  assert.deepEqual(INSTALLER_ARGS, ['/S', '--force-run']);
});

test('an AI-Shift that said it quits, or did not answer in time, gets three minutes until its processes are gone; after any other answer it is ten seconds', () => {
  const body = macro(installer, 'customCheckAppRunning');
  const from = body.indexOf('askToQuit:');
  const pause = 250;
  assert.deepEqual(body.slice(from, from + 19), [
    'askToQuit:', '!insertmacro callApp "--quit" 40000',
    `StrCpy $R3 ${10_000 / pause}`,
    `\${If} $R0 == "${EXIT.done}"`, '${OrIf} $R0 == "timeout"', // as text: "=" takes the "error" and the "timeout" of nsExec for 0
    `StrCpy $R3 ${(3 * 60_000) / pause}`,
    '${EndIf}',
    'StrCpy $R1 0', '${Do}', 'ClearErrors', 'FileOpen $R2 "${APP_EXE}" a', '${IfNot} ${Errors}', 'FileClose $R2', 'Goto notRunning', '${EndIf}',
    `Sleep ${pause}`, 'IntOp $R1 $R1 + 1', '${LoopUntil} $R1 >= $R3',
    'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY askToQuit',
  ]);
});

test('so does an update that gives up because the version before could not be removed; without --force-run it is what the template does', () => {
  const template = fs.readFileSync(path.join(ROOT, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include', 'installUtil.nsh'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  const handler = template.slice(template.indexOf('Function handleUninstallResult'));
  const its = handler.slice(0, handler.indexOf('FunctionEnd'));
  // this is where the template asks for it, instead of its own answer
  const asks = its.indexOf('!ifmacrodef customUnInstallCheck');
  assert.deepEqual(its.slice(asks - 1, asks + 4), ['${if} "$rootKey_uninstallResult" == "SHELL_CONTEXT"', '!ifmacrodef customUnInstallCheck', '!insertmacro customUnInstallCheck', 'Return', '!endif']);
  const own = its.slice(its.indexOf('IfErrors 0 +3'));
  assert.deepEqual(own, [
    'IfErrors 0 +3', 'DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`', 'Return',
    '${if} $R0 != 0', 'MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"', 'DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`', 'SetErrorLevel 2', 'Quit', '${endif}',
  ], 'another version of the template: compare customUnInstallCheck with it again');

  const body = macro(installer, 'customUnInstallCheck');
  assert.deepEqual(body.slice(0, 4), ['${If} ${Errors}', own[1], own[2], '${EndIf}']);
  const [message, start] = [body.findIndex((l) => l.startsWith('MessageBox ')), body.indexOf('!insertmacro startAgain')];
  assert.equal(body[message], `${own[4]} /SD IDOK`, 'the same message, that nobody has to close in a silent installer');
  assert.ok(start > message && start > body.indexOf(own[5]), 'last: it uses $R0, which holds the code until then');
  assert.deepEqual(body.slice(4).filter((_, i) => i + 4 !== start).map((l) => l.replace(' /SD IDOK', '').toLowerCase()), own.slice(3).map((l) => l.toLowerCase()), 'and nothing else');
});

test('an uninstall takes the automatic continue out of Claude Code, whatever the answer about the data was; an update keeps it', () => {
  const body = macro(installer, 'customUnInstall');
  const call = body.findIndex((l) => l.startsWith('!insertmacro callApp "--remove-hook"'));
  const from = body.lastIndexOf('${IfNot} ${isUpdated}', call);
  assert.ok(call > 0 && from > 0 && !body.slice(from + 1, call).some((l) => /^\$\{/.test(l)), 'asks for nothing but the update');
  const depth = body.slice(0, from).reduce((n, l) => n + (/^\$\{(If|IfNot)\}/.test(l) ? 1 : l === '${EndIf}' ? -1 : 0), 0);
  assert.equal(depth, 0, 'not inside the part about the data');
});

test('the uninstaller tells what is still in Claude Code in a message of its own, after a Yes and after a No, when somebody is there', () => {
  const plain = (name) => macro(installer, name).map((l) => l.replace(/ ;.*$/, ''));
  const body = plain('customUnInstall');
  const { inClaude, ...data } = EXIT;
  // the number comes on top of the code of the data, and is taken off before that is looked at
  assert.deepEqual(plain('noteClaudeCode'), [
    `\${If} $R0 >= ${inClaude}`, `\${AndIf} $R0 <= ${inClaude + Math.max(...Object.values(data))}`, `IntOp $R0 $R0 - ${inClaude}`, 'StrCpy $inClaudeCode 1', '${EndIf}',
  ]);
  for (const s of ['--remove-data', '--remove-hook']) assert.equal(body[body.findIndex((l) => l.startsWith(`!insertmacro callApp "${s}"`)) + 1], '!insertmacro noteClaudeCode', s);
  assert.deepEqual(body.join('\n').match(/\$R0 [!=]= "\d+"/g), [`$R0 == "${EXIT.kept}"`, `$R0 == "${EXIT.open}"`, `$R0 == "${EXIT.refused}"`, `$R0 != "${EXIT.done}"`]);

  const box = body.findIndex((l) => l.includes('$(claudeCodeLeft)'));
  assert.ok(box > body.findIndex((l) => l.includes('--remove-hook')));
  assert.deepEqual(body.slice(box - 2, box + 2), ['${If} $inClaudeCode == 1', '${AndIf} $asked == 1', 'MessageBox MB_OK|MB_ICONINFORMATION "$(claudeCodeLeft)"', '${EndIf}']);
  // somebody is there when the question about the data was asked: not in a silent uninstall, not in an update
  const init = plain('customUnInit');
  const from = init.indexOf('${If} ${Errors}');
  assert.deepEqual([init.indexOf('StrCpy $asked 0') < from, init.slice(from, from + 4)], [true, ['${If} ${Errors}', '${AndIfNot} ${isUpdated}', '${AndIf} ${FileExists} "${APP_EXE}"', 'StrCpy $asked 1']]);
  assert.equal(installer.filter((l) => l.startsWith('StrCpy $asked 1')).length, 1);
});

test('a shortcut or a "start with Windows" entry is deleted only when it starts the exe in this folder', () => {
  const guards = { removeShortcut: /^\$\{If\} \$R3 == "\$\{APP_EXE\}"$/, removeLoginItem: /^\$\{(If|OrIf)\} \$R3 == ('"\$\{APP_EXE\}"'|"\$\{APP_EXE\}")$/ };
  for (const [name, guard] of Object.entries(guards)) {
    const body = macro(installer, name);
    const first = body.findIndex((l) => /^(Delete|DeleteRegValue|WinShell::)/.test(l));
    assert.ok(first > 1 && guard.test(body[first - 1]), `${name}: ${body[first - 1]}`);
  }
  const rest = installer.filter((l) => /^(Delete |DeleteRegValue|WriteReg|CreateShortCut)/.test(l) && ![...macro(installer, 'removeShortcut'), ...macro(installer, 'removeLoginItem')].includes(l));
  assert.deepEqual(rest.map((l) => l.replace(/ ".*/, '')), ['DeleteRegValue HKCU', 'CreateShortCut', 'Delete', 'Delete'], rest.join('\n'));
  assert.ok(!installer.some((l) => /\$DESKTOP|\$SMSTARTUP|\$QUICKLAUNCH/.test(l)), 'the start menu only');
});

test('the texts of the installer: both languages, plain hyphens, and what stays signed in', () => {
  const texts = installer.map((l) => /^LangString (\w+) \$\{LANG_(\w+)\} "(.*)"$/.exec(l)).filter(Boolean).map(([, name, lang, text]) => ({ name, lang, text }));
  const names = (lang) => texts.filter((t) => t.lang === lang).map((t) => t.name).sort();
  const templates = ['win7Required', 'x64WinRequired', 'installing', 'appCannotBeClosed', 'decompressionFailed', 'uninstallFailed', 'areYouSureToUninstall'];
  assert.deepEqual(names('HEBREW'), [...names('ENGLISH'), ...templates].sort(), 'electron-builder has its own English for the last ones');
  for (const t of texts) assert.doesNotMatch(t.text, /[\u2010-\u2015\u05be]/, t.name);
  // without a mark the slash is shown behind the folder, and the dots of a window that reads from the left before the text
  for (const t of texts) if (t.lang === 'HEBREW') assert.doesNotMatch(t.text, /(?<!\$\{U\+200E\})\/D=/, t.name);
  assert.ok(texts.find((t) => t.name === 'installing' && t.lang === 'HEBREW').text.endsWith('...${U+200F}'));
  const [en, he] = ['ENGLISH', 'HEBREW'].map((lang) => texts.find((t) => t.name === 'deleteDataToo' && t.lang === lang).text);
  for (const t of [en, he]) for (const part of ['Codex', 'ClaudeProfile-${CLAUDE_PROFILE}', '$claudeFolder']) assert.ok(t.includes(part), part);
  // what goes with the sign-in of an account: the same words as in the question before a disconnect
  const goes = {
    en: 'also ones that exist only there, and what Claude Code saved for it, for example the list of typed prompts and earlier versions of changed files',
    he: 'גם כאלה שקיימות רק בו, ומה ש-Claude Code שמר בשבילו, למשל רשימת ההודעות שהוקלדו וגרסאות קודמות של קבצים ששונו',
  };
  for (const [lang, text] of [['en', en], ['he', he]]) for (const t of [text, makeT(lang)('account.disconnect_confirm_claude')]) assert.ok(t.includes(goes[lang]), t);
  for (const t of texts) if (t.name === 'claudeCodeLeft') for (const part of ['$PROFILE\\.claude', 'skills\\${CONTINUE_PLUGIN}', '${HOOK_FOLDER}$\\r', '${SETTINGS_COPY}']) assert.ok(t.text.includes(part), part);
  for (const key of ['wrongFolder', 'foreignFolder', 'deleteDataToo', 'dataLeft', 'dataOpen', 'dataRefused', 'dataStays', 'claudeCodeLeft']) {
    const paths = (lang) => texts.filter((t) => t.name === key && t.lang === lang).map((t) => (t.text.match(/\$(INSTDIR|PROFILE|claudeFolder|stays|\{(DATA_DIR|CONTINUE_PLUGIN|HOOK_FOLDER|SETTINGS_COPY)\})|\/D=/g) ?? []).join());
    assert.deepEqual(paths('HEBREW'), paths('ENGLISH'), `${key}: the same facts`);
  }
});

test('a release is not built without the list, the publisher and the copyright holder; the test channel only says so', () => {
  const ready = { list: 'D:\\list.txt', publisher: 'Somebody', license: 'Copyright (c) 2030 Somebody' };
  const holes = [
    { list: null },
    { publisher: PUBLISHER_PLACEHOLDER }, { publisher: '' }, { publisher: ' ' },
    ...['Copyright (c) 2030 <COPYRIGHT HOLDER>', 'Copyright (c) 2030 ', 'Copyright (c) 2030\n\nPermission', ''].map((license) => ({ license })),
  ];
  assert.equal(releaseProblem('release', ready, false), null);
  for (const hole of holes) {
    assert.match(releaseProblem('release', { ...ready, ...hole }, false).stop, /not ready for a release: no [^,]+ \([^)]+\)\. .*--for-inspection/);
    assert.deepEqual(Object.keys(releaseProblem('release', { ...ready, ...hole }, true)), ['warn'], 'built only to look at it');
    assert.deepEqual(Object.keys(releaseProblem('test', { ...ready, ...hole }, false)), ['warn']);
  }
});

test('the third-party notices name the versions that are built in', () => {
  const notices = fs.readFileSync(path.join(ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8').split('\n');
  for (const [name, folder] of Object.entries({ Electron: 'electron', koffi: 'koffi', Preact: 'preact', 'electron-builder': 'electron-builder' })) {
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', folder, 'package.json'), 'utf8'));
    assert.ok(notices.some((l) => l.startsWith(`| [${name}](`) && l.includes(`| ${version} |`)), `${name} ${version}`);
  }
});

test('every fuse of Electron is set on purpose', () => {
  assert.deepEqual(Object.keys(FUSES).sort(), Object.keys(FuseV1Options).filter((k) => !/^\d+$/.test(k)).sort());
  const { RunAsNode, EnableNodeOptionsEnvironmentVariable, EnableNodeCliInspectArguments, EnableEmbeddedAsarIntegrityValidation, OnlyLoadAppFromAsar, GrantFileProtocolExtraPrivileges } = FUSES;
  assert.deepEqual([RunAsNode, EnableNodeOptionsEnvironmentVariable, EnableNodeCliInspectArguments, GrantFileProtocolExtraPrivileges], [false, false, false, false]);
  assert.deepEqual([EnableEmbeddedAsarIntegrityValidation, OnlyLoadAppFromAsar], [true, true]);
});
