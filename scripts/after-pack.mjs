// The step between packing and the installer (electron-builder's afterPack hook, scripts/dist.mjs):
//   1. writes the app id into the version texts of the exe. The installer knows AI-Shift by it, and starts and
//      replaces no program without it (installer/installer.nsh).
//   2. sets the fuses of the exe: switches inside Electron's own binary, which nothing outside it can turn
//      back on. All of them are named, so a new Electron with a new fuse fails the build.
//   3. writes the list of installed files for the uninstaller, which deletes these and nothing else.
import { flipFuses, FuseV1Options, FuseVersion, getCurrentFuseWire } from '@electron/fuses';
import { editWindowsResources } from 'app-builder-lib/out/util/resEdit.js';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { hookFolder, settingsCopy } from '../src/engine/claude/autoContinue/entries.ts';

export const FUSES = {
  RunAsNode: false, // ELECTRON_RUN_AS_NODE would turn the exe into a tool that runs any script
  EnableCookieEncryption: false, // Electron's default; the app keeps no cookies
  EnableNodeOptionsEnvironmentVariable: false, // NODE_OPTIONS=--require ... would load code into the app
  EnableNodeCliInspectArguments: false, // --inspect would open a debugger port
  EnableEmbeddedAsarIntegrityValidation: true, // a changed app.asar does not start; koffi.node, beside it, is not checked
  OnlyLoadAppFromAsar: true, // nor does a folder named "app" beside it
  LoadBrowserProcessSpecificV8Snapshot: false, // Electron's default
  GrantFileProtocolExtraPrivileges: false, // the page has an address of its own (src/main/page.ts)
  WasmTrapHandlers: true, // Electron's default
};

/** { fuse name: true | false } of an exe. Only names this file knows; a missing one is an error. */
export async function readFuses(exe) {
  const wire = await getCurrentFuseWire(exe);
  return Object.fromEntries(Object.keys(FUSES).map((name) => {
    const v = String.fromCharCode(wire[FuseV1Options[name]]);
    if (v !== '0' && v !== '1') throw new Error(`fuse ${name} is in an unknown state`);
    return [name, v === '1'];
  }));
}

/** Is the app id in the version texts of an exe? A name, then its value, which starts at a multiple of 4 bytes. */
export const hasAppId = (exe, brand) => readFileSync(exe).includes(Buffer.from(`AppId\0\0${brand.appId}\0`, 'utf16le'));

async function setFuses(exe) {
  const config = Object.fromEntries(Object.entries(FUSES).map(([name, on]) => [FuseV1Options[name], on]));
  await flipFuses(exe, { version: FuseVersion.V1, strictlyRequireAllFuses: true, ...config });
}

/** Everything below `dir` as { files, dirs } with backslash paths; a folder comes after what is in it. */
export function contents(dir) {
  const files = [];
  const dirs = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) throw new Error(`a link in the package: ${relative(dir, p)}`);
      if (e.isDirectory()) {
        walk(p);
        dirs.push(relative(dir, p));
      } else files.push(relative(dir, p));
    }
  };
  walk(dir);
  return { files, dirs };
}

/** The part of the installer script that depends on the build: installer/installer.nsh uses it. */
export function installerScript(dir, brand) {
  const { files, dirs } = contents(dir);
  const odd = [...files, ...dirs].find((p) => !/^[\w.@() \\-]+$/.test(p));
  if (odd) throw new Error(`a file name the installer script cannot hold: ${odd}`);
  const names = new Set([...files, ...dirs].map((p) => p.split('\\')[0]));
  return [
    '; Written by scripts/after-pack.mjs for this one build.',
    `!define SHORTCUT "${brand.shortcut}"`,
    `!define LOGIN_ITEM "${brand.loginItem}"`,
    `!define DATA_FOLDER "${brand.dataFolder}"`,
    `!define CLAUDE_PROFILE "${brand.claudeProfile}"`,
    `!define CONTINUE_PLUGIN "${brand.continuePlugin}"`,
    `!define HOOK_FOLDER "${hookFolder(brand)}"`,
    `!define SETTINGS_COPY "${settingsCopy(brand)}"`,
    '; ANSWER = 1 when NAME is one of the names directly in the install folder',
    '!macro isInstalledName ANSWER NAME',
    '  StrCpy ${ANSWER} 0',
    ...[...names].map((n) => `  \${IfThen} "\${NAME}" == "${n}" \${|} StrCpy \${ANSWER} 1 \${|}`),
    '!macroend',
    '!macro removeInstalledFiles',
    ...files.map((p) => `  Delete "$INSTDIR\\${p}"`),
    ...dirs.map((p) => `  RMDir "$INSTDIR\\${p}"`),
    '!macroend',
    '!include /CHARSET=UTF8 "${BUILD_RESOURCES_DIR}\\installer.nsh"',
    '',
  ].join('\r\n');
}

/** `script` = where the generated installer part goes. */
export async function afterPack({ appOutDir, packager }, brand, script) {
  const exe = join(appOutDir, `${brand.exeName}.exe`);
  const { version } = packager.appInfo;
  await editWindowsResources({ file: exe, versionStrings: { AppId: brand.appId }, fileVersion: version, productVersion: version });
  await setFuses(exe);
  writeFileSync(script, installerScript(appOutDir, brand));
}
