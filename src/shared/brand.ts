// The identity of the app, and the ONLY place for it: name, publisher, ids, addresses, folders.
// Window titles, the tray, every text (`{app}` in src/renderer/i18n.ts), the texts for the AI programs, the app
// user model id, the log header, the login item, the added Claude profiles and the installer
// (scripts/dist.mjs) all read it from here. A new name = the three lines of NAME (and package.json, which a
// test compares).
//
// The channel is fixed at build time (`__SHIFT_CHANNEL__`, scripts/build-main.mjs and vite.config.ts):
//   release  the public edition
//   test     a separate app beside it: its own name, data folder, single-instance lock, app id, install
//            folder and login item, so a build under test never meets an installed AI-Shift
// Whatever was not built as `release` on purpose (dev builds, plain `node --test`, the inspection CLI) is
// `test`: it can never open the data folder of the public edition.
declare global {
  const __SHIFT_CHANNEL__: 'release' | 'test' | undefined;
  const __SHIFT_VERSION__: string | undefined;
}

export type Channel = 'release' | 'test';

/** Not decided yet. scripts/dist.mjs builds no release while the publisher is still this text. */
export const PUBLISHER_PLACEHOLDER = 'Publisher not set';

/** The name in its three spellings. Everything below is made of them. */
const NAME = {
  /** as people read it; also the exe, the installer, the data folder */
  shown: 'AI-Shift',
  /** letters only: app id, added Claude profiles */
  id: 'AIShift',
  /** lower case: npm name, install folder, log files */
  package: 'ai-shift',
};

export interface Brand {
  channel: Channel;
  /** what people see: window title, tray, texts, installer, "Installed apps" */
  productName: string;
  /** the program file, without `.exe` */
  exeName: string;
  /** the installer file, without the version and `.exe` */
  installerName: string;
  /** the entry in the start menu; when another program has it already, the installer adds ` 2` */
  shortcut: string;
  publisher: string;
  /** App user model id. The installer derives its registry key from it: never change it after the first release. */
  appId: string;
  /**
   * npm-style name: the install folder below %LOCALAPPDATA%\Programs, the client name Codex gets, and the start of
   * the names of files the app makes (its log, the copies of a replaced file in a seat)
   */
  packageName: string;
  /** the folder below %LOCALAPPDATA% that holds everything the app owns (src/engine/dataFolder.ts) */
  dataFolder: string;
  /** name of the "start with Windows" entry (src/main/loginItem.ts); when another program has it already, ` 2` is added */
  loginItem: string;
  /** Claude profiles the app adds are called `ClaudeProfile-<this><number>` (src/engine/claude/added.ts) */
  claudeProfile: string;
  /** the automatic continue (src/shared/autoContinue.ts): the name of its folder in Claude Code, and the start of its pipe's */
  continuePlugin: string;
  /** '' = not decided: whatever needs the address stays switched off */
  homepageUrl: string;
  repositoryUrl: string;
  /** where new versions are looked for (src/main/update/keys.ts); '' = nowhere, so the test edition never asks */
  updateUrl: string;
}

/** The repository. Never rename it, nor the account: installed apps look for updates at this address. */
const REPOSITORY = 'https://github.com/MatanSaban/ai-shift';

export function brandOf(channel: Channel): Brand {
  const test = channel === 'test';
  const productName = test ? `${NAME.shown} Test` : NAME.shown;
  const oneWord = test ? `${NAME.shown}-Test` : NAME.shown;
  const packageName = test ? `${NAME.package}-test` : NAME.package;
  return {
    channel,
    productName,
    exeName: productName,
    installerName: `${oneWord}-Setup`,
    shortcut: productName,
    publisher: 'Matan Saban',
    appId: test ? `${NAME.id}.Widget.Test` : `${NAME.id}.Widget`,
    packageName,
    dataFolder: oneWord,
    loginItem: productName,
    claudeProfile: test ? `${NAME.id}Test` : NAME.id,
    continuePlugin: `${packageName}-autocontinue`,
    homepageUrl: '',
    repositoryUrl: REPOSITORY,
    updateUrl: test ? '' : `${REPOSITORY}/releases`,
  };
}

export const CHANNEL: Channel = typeof __SHIFT_CHANNEL__ !== 'undefined' && __SHIFT_CHANNEL__ === 'release' ? 'release' : 'test';
export const BRAND: Brand = brandOf(CHANNEL);

/**
 * Who built the app: the credit at the very bottom of the settings, the same on both channels. The page asks main for
 * the place 'credit' and never sends an address; main opens this one, after a look at its host (src/main/places.ts).
 * The address says that a click came from AI-Shift, and nothing about the user or the PC. `INSTAGRAM` is the person
 * beside it, the place 'instagram'; that address says nothing at all.
 */
export const CREDIT = {
  name: 'Red Ghost',
  host: 'red-ghost.co.il',
  url: 'https://red-ghost.co.il/?ref=ai-shift&utm_source=ai-shift&utm_medium=app&utm_campaign=credit',
} as const;
export const INSTAGRAM = {
  host: 'www.instagram.com',
  url: 'https://www.instagram.com/matan_saban/',
} as const;

/** The version of package.json; '0.0.0' where nothing was built (tests, the inspection CLI). */
export const VERSION: string = typeof __SHIFT_VERSION__ === 'undefined' ? '0.0.0' : __SHIFT_VERSION__;
