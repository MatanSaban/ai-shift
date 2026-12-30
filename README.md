# AI-Shift

A small widget at the top of the Windows screen. It shows how much of the usage limits of your Claude and Codex
accounts is used, and helps you continue the work in another of your own accounts. It does not change those limits.

**Windows only. Pre-release: not ready for general use yet.**

AI-Shift is not affiliated with Anthropic or OpenAI.

## Install

You need Windows 10 or later, 64-bit (x64), and the Claude app, after one conversation was opened in its Code tab, or
the Codex app. To continue work in another account you need a second account of your own.

Double-click the installer, `AI-Shift-Setup-<version>.exe`, in Explorer. It installs AI-Shift for your Windows user
and needs no administrator rights. It is not signed, so Windows warns before it opens it. At the end AI-Shift starts
by itself. Later you start it from the start menu, or let it start with Windows (a switch in its settings).

Always start the installer, the app and its removal from Windows itself (Explorer, the start menu, Settings), not
from a terminal inside the Claude app, and do not ask Claude to start them there. Windows gives a program that is
started there a private copy of your app data: whatever is installed or saved from there ends up in that copy
only, and is missing when you start AI-Shift yourself.

AI-Shift looks for a new version once a day and shows a card. One click downloads it, checks it and installs it; your
settings and sign-ins stay. You can switch this off in the settings, under "About", or start a new installer by hand as
before.

Beside the installer in each release on GitHub is a file `AI-Shift-Setup-<version>.exe.sha256.txt`. To see whether your
download arrived in one piece, open PowerShell in its folder and run `Get-FileHash AI-Shift-Setup-<version>.exe`: it has
to show the number that stands in that file (capital or small letters make no difference). This does not tell you who
put the installer there, because both files come from the same page. The updates inside AI-Shift are checked for that
too, see "What is checked, and what is not".

## First run

A card says what AI-Shift does, what it needs and what it keeps. You can open it again in the settings, under "About".

- **Where it is.** A thin strip in the middle of the top edge of the screen. With the mouse on it, it opens into a
  bar; a click on an account shows its conversations. To quit, right-click the icon near the clock, then "Quit".
- **Your accounts** show up by themselves. "Connect" at an account opens a terminal window with the official sign-in of
  Claude Code or Codex, and then the browser; from then on its numbers are live. The plus in the bar adds another
  account: for Claude in a separate window of the Claude app, for Codex with a sign-in in a terminal window.
- **When an account reaches its limit**, AI-Shift tells you and offers to move the conversation. In the settings you
  can also choose that it only tells you, or that the conversation moves by itself after a countdown with a Cancel
  button.
- **No conversation moves anywhere at first.** An account can get conversations only after you switched on
  "Conversations may be moved here" for it. Before the first move to the other company, Anthropic or OpenAI, AI-Shift
  asks you, and says what goes over.
- **After a move** the conversation is open in the other account, and in an app you do the last step yourself. In the
  Claude app: approve the move where Claude asks for it, click "Copy prompt" on the card of AI-Shift, paste the text
  into the conversation and send it. In the Codex app the text is already there, and so it is in the Claude app for a
  conversation that comes from Codex (choose its working folder first): you only send it. In a terminal window the text
  is sent at once.

## What it reads, keeps and hands over

AI-Shift reads the Claude Code and Codex conversations on this PC, and the usage data and settings that these programs
keep on it. It has no server of its own, and nothing is sent to the people who made it. The Claude Code and Codex
programs, which AI-Shift starts to get the usage numbers, connect to Anthropic and OpenAI as usual.

Once a day AI-Shift gets a small file from the releases of this repository on GitHub, to see whether there is a new
version, and after your click it downloads the installer from there. GitHub sees your IP address and which file was
asked for, as with every download. AI-Shift sends no id and nothing about you, your accounts or your conversations; we
see only the number of downloads that GitHub counts. With the switch in About off, none of this happens, except when you
click "Check now".

The last line of the settings is a credit with two links: to instagram.com/matan_saban and to red-ghost.co.il. A link
opens in your browser, and only when you click it. The address of the second one says that the click came from AI-Shift,
and neither says anything about you or your PC. The picture in that line is a file of the app. The "Source code"
button in About, and "What's new" at a new version, open the pages of AI-Shift on GitHub in the same way: in your
browser, and only when you click them.

What it keeps is in `%LOCALAPPDATA%\AI-Shift`:

- the settings, the latest usage numbers, the last 200 activities, and the moves that wait or ended in the last 3 days
  with the prompt that was handed over. These hold the names of conversations, and they can hold the path of a working
  folder or a project folder;
- summaries of moved conversations, for 7 days: from the end of the move, or from when they were made if there was no
  move. A move that waits in a draft which you do not send is cancelled after 7 days, with those that wait behind it;
- log files, for 14 days, and working copies of Codex conversations, which are deleted right after they were read;
- the installer of a new version, until it has run;
- the sign-ins you made through AI-Shift, and the Codex conversations that it opened in a terminal window;
- for each connected Claude account its Claude settings (`settings.json`, `CLAUDE.md`), also settings that you keep for
  this account only, with up to 3 earlier versions of them for 30 days at most;
- and what Claude Code itself saves in the folder of such an account, for example the list of the prompts you typed
  (`history.jsonl`) and earlier versions of the files it changed (`file-history`).

Old files are deleted only while AI-Shift runs. "Disconnect" at an account deletes its sign-in, and with it the settings
of the account and what Claude Code saved there (for Codex: the conversations from terminal windows, and the sign-ins to
MCP servers that you made in such a window). Your Claude conversations stay. If your organisation prescribes where Codex
keeps sign-ins, the one of a Codex account can be outside its folder. "Disconnect" does not delete it then.

In a move between two Claude accounts the conversation itself continues in the other account, with everything in it. In
a move to or from Codex, and between two Codex accounts, the other account gets a summary with quotes from the messages,
and the location of the full conversation file on this PC, which its program can read too. In the summary AI-Shift masks
what looks like a password or a key, but it cannot recognise every one: a summary can hold what the conversation held.
All connected Claude accounts work with the same conversation folder on this PC, so each of them can open the
conversations of the others.

## What it adds to your Claude folder

When you connect a Claude account, or move a conversation to one, AI-Shift creates the folders `projects`, `agents`,
`skills`, `hooks`, `rules`, `commands`, `plugins`, `agent-memory`, `workflows` and `output-styles` in your Claude
folder (`.claude` in your user folder), empty, where they are missing. If the Claude folder itself is missing, it is
created too. At its start and while it runs, AI-Shift creates again whichever of the ten is missing, but only in a
Claude folder that is there. The app itself writes nothing else there.

The reason: every connected account has a folder of its own in the data of AI-Shift, with links to these ten
folders. So what you save while you work with that account, a conversation, an agent or a skill, is in your own
Claude folder and stays when the account is removed. Without the links it would be saved in the folder of the
account only, and deleted with it.

So AI-Shift does not start Claude Code for an account while one of the links is missing, when the folder of the
account is not certainly the one it made, or when your settings are not in it, and says so at the account:

- **Your Claude folder was not found.** Put it back, or sign in again at the account to get a new, empty one.
- **Your Claude folder is in another place.** The environment variable `CLAUDE_CONFIG_DIR` names another folder than the
  usual one, `.claude` in your user folder, and your rules and settings reach the accounts only from the usual one. Move
  the folder back and delete the variable, or put a link to it in the usual place. Then start AI-Shift again.
- **A link is missing.** The log file (`logs` in the data folder) says which one. Most often there is a real folder
  with that name and with files in it in the folder of the account, `%LOCALAPPDATA%\AI-Shift\seats\claude-...`.
  Move the files into the folder with the same name in your Claude folder and delete the empty one: AI-Shift makes
  the link within a few minutes.
- **It is not certain that the folder is the one AI-Shift made.** Most often there is a link in its place, or in the
  place of the folder `seats` around it. Remove the link and sign in again at the account.
- **Your settings could not be put there.** `settings.json` and `CLAUDE.md` of your Claude folder also say what
  Claude must not do, so they belong in the folder of the account too: `settings.json` as a link or as a copy,
  `CLAUDE.md` as one line that imports yours. When that fails, for example because another program holds the file,
  AI-Shift tries again every minute.

Two more things hold up only a move into a terminal window. The account says which one it is:

- **The settings of the account are not yours any more.** AI-Shift does not undo a change that was made while you
  worked with the account. It asks you which settings count there from now on, and a move waits for the answer as long
  as something that yours say is missing there: a rule that forbids something or asks first, a hook, or your
  `CLAUDE.md`. It also waits while any other setting is not the same. These make no difference: the lists of what is
  allowed (`allow`, `additionalDirectories`), the days after which old conversations are deleted, and what changes only
  the model, the language or how Claude Code looks (`model`, `effortLevel`, `language`, `theme` and the like). A list of
  rules with an exception in it (a path that begins with `!`) has to be the same, in its order.
- **There is a mistake in `settings.json`.** Claude Code can go on without a file that it cannot read, and so without
  your rules. Correct the file in your Claude folder; for an account with settings of its own, "Back to the main
  settings" is enough. It has to be plain JSON: no comments, and no comma after the last entry.
  Claude Code also leaves out the whole file when it does not accept one value in it, for example
  `"cleanupPeriodDays": 0`. AI-Shift cannot see that: the window opens, and Claude Code asks there what to do. Only the
  answer that ends it ("Exit and fix manually") keeps your rules. With the others it goes on without them.

Claude Code deletes old conversations by itself, after the number of days that `cleanupPeriodDays` in its settings says
(30 if nothing is set), and those of the Claude app only if `desktopSessionCleanupPeriodDays` is set too. Your connected
accounts share one folder of conversations. So when AI-Shift runs Claude Code itself, to read the usage, to check the
sign-in or to sign in, it tells it not to delete any. In a window that AI-Shift opens on an account whose
`settings.json` is not the same as yours, the longest time counts: yours, the one of the account, or the one in the
settings of the folder you work in. When you start Claude Code on such an account in any other way, the time of the
account counts. If your organisation manages the settings of Claude Code, a time limit set there still applies, and then
to the conversations of all connected accounts, because they share the one folder.

The code holds one more feature, which this version does not offer: after a move because of a usage limit, AI-Shift
could start the conversation again in the other account by itself, with a hook in Claude Code. There is no switch for
it in this version, and nothing is written into your Claude folder for it.

## When Claude or Codex is found but not started

AI-Shift starts Claude and Codex only when it is sure that they are the real ones: the installed app package of
Anthropic or OpenAI in `C:\Program Files\WindowsApps`, or a program with their valid signature in your own user
folder or in Program Files. Anything else is not started, and the reason is shown at the account:

- **It is in another folder**, or on a network drive. Install the program again in its usual place.
- **The app is on another drive.** Windows can keep installed apps on a second drive; this version does not start
  them from there. Move the app back to the drive of Windows: Settings > Apps > Installed apps, the menu of the
  app, Move. When the menu has no Move, remove the app and install it again; which drive new apps go to is set in
  Settings > System > Storage > Advanced storage settings > Where new content is saved.
- **Windows does not confirm its signature.** The file was changed, is damaged or is not from Anthropic or OpenAI.
  Install the program again from their own site.
- **Its file cannot be checked right now.** Another program is using it, for example its own update. There is nothing
  to do: AI-Shift tries again by itself.

## Uninstall

Windows Settings > Apps > Installed apps > AI-Shift > Uninstall. This closes AI-Shift, removes the program, its
start menu shortcut and the "Start with Windows" entry, and asks whether to delete your AI-Shift data and sign-ins
too. If you answer No, they stay in `%LOCALAPPDATA%\AI-Shift` for a later installation.

To delete only the data, run `"%LOCALAPPDATA%\Programs\ai-shift\AI-Shift.exe" --remove-data` in a Command Prompt.
It does not ask again. Prefer this to deleting the folder by hand: it holds links into your own Claude folder, and
some tools delete what a link points to.

Open the Command Prompt from the start menu, not inside the Claude app: Windows gives programs that are started
there a private copy of your app data, and AI-Shift refuses to delete anything in such a copy.

Nothing is deleted while a terminal window that AI-Shift opened on one of its accounts is still open. Files in the
data folder that are not from AI-Shift stay.

The data includes what is kept only there: the Codex conversations that AI-Shift opened in a terminal window; the
settings that a Claude account has for itself; and what Claude Code saved in the folders of the accounts, such as the
list of the prompts you typed, earlier versions of the files it changed, and the themes and keyboard shortcuts
(`themes`, `keybindings.json`) that you set up in Claude Code windows that AI-Shift opened. Claude conversations are in
your own Claude folder and stay. Conversations that a Claude account of AI-Shift has saved nowhere else stay too, and
the uninstaller shows where they are.

A Claude account that you added in AI-Shift stays signed in: its sign-in is in a profile folder of the Claude app,
which AI-Shift does not delete. To remove it, close the Claude window of that account and delete its folder,
`ClaudeProfile-AIShift2`, `ClaudeProfile-AIShift3` and so on, from

- `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Local` for the usual Claude app, which Windows keeps in a
  folder of its own, or
- `%LOCALAPPDATA%` for a Claude app without such a folder.

## Known limits

- Of Claude, AI-Shift shows the conversations of the Code tab of the Claude app. Conversations that you start yourself
  with Claude Code in a terminal or in an editor are not shown.
- An account that is not connected has only the last numbers that the Claude app or Codex saved; for Claude that is the
  weekly limit alone.
- A conversation that moves to or from Codex goes on from a summary, not from the whole conversation.
- On a connected Claude account, Claude Code follows the imports in your `CLAUDE.md` (`@file`) three files deep, not
  four: there your file is an import itself.
- A rule in your `settings.json` with one slash in front of its path, such as `Read(/private/**)`, counts from the
  folder of the settings file. In your own sessions that is your Claude folder, but on a connected account it is the
  folder of that account: your own `private` folder is not protected there. `Read(~/.claude/private/**)` protects it
  everywhere.
- AI-Shift does not see that `settings.json` has a value which Claude Code does not accept. Claude Code then leaves out
  the whole file, with all your rules, and asks about it in its window: choose the answer that ends it, as described
  above under "There is a mistake in `settings.json`".
- AI-Shift sees that your Claude folder is in another place (`CLAUDE_CONFIG_DIR`) only when the variable is set in
  Windows. When only the profile of a shell sets it, for example of PowerShell or Git Bash, Claude Code starts on the
  connected accounts all the same, without your rules from that folder.
- In a Codex window on an account that you added in AI-Shift, the rules and settings of your own Codex folder
  (`AGENTS.md`, `rules` and `config.toml` in `.codex`) do not count, not even a rule that forbids something.
- A folder that held conversations stays when its account is disconnected. To connect this account again, first move
  them to your own Claude folder, as described above under "A link is missing".
- The interface is in English and Hebrew.

## What is checked, and what is not

AI-Shift does not start when its program code, `resources\app.asar`, was changed. One file is outside that check:
`koffi.node`, the library with which it calls Windows, lies beside the archive. The install folder belongs to
your Windows user, so a program that runs as you can change what is in it, as with every app that is installed
for one user.

An update is installed only when it carries a valid signature. The key for it is not on GitHub, so somebody who gets
into the GitHub account cannot send you a program through an update. The installer itself is not signed for Windows. If
an update is cut off while it replaces the files, for example by a power failure, AI-Shift can be missing afterwards:
run the installer again, your data is still there.

Whether a conversation in the Claude app is still at work is read from the times in the files of that app. A clock that
is set back while the Claude app runs is not noticed: a conversation that has written nothing for 15 minutes can then
count as finished, and be moved, although it is still at work.

## Development

Node.js 24 or newer.

```
npm ci
npm run build        release build into dist/
npm run build:dev    development build into dist-dev/ (mock data, developer switches)
npm test
npm run check:clean  cleanliness check of the tree and of dist/
```

## Build from source

```
npm ci
npm run dist         the installer, into dist-package/release/
npm run dist:test    the same app as "AI-Shift Test", with its own name, data and install folder: for trying
                     a build beside an installed AI-Shift; into dist-package/test/
```

The build downloads Electron and the installer tools (NSIS, 7-Zip) from their releases on GitHub and checks
their checksums. The installer is not signed.

`npm run dist` makes what is published. It stops while no publisher or copyright holder is set, and without a
list of private strings to look for in the result (`-- --list <file>`, not part of this repository). To build the
installer only for yourself, add `-- --for-inspection`; its name then says INSPECTION.

After that the installer is signed for the updates and put on GitHub: `node scripts/release.mjs sign`, then
`node scripts/release.mjs publish`. Only an installer whose build got to the end, with every check passed, is signed.
A published release is never taken back, because installed copies remember the newest version they saw and take no older
one: a mistake in it is put right in a newer release.
The key is made once with `node scripts/release-key.mjs` and is not part of this repository. If you publish an
edition of your own, change `REPOSITORY` in `src/shared/brand.ts` and `RELEASE_KEYS` in `src/main/update/keys.ts`: with
the ones that are there now, it would update itself to the AI-Shift of this repository.

The released app uses the Saviv typeface, the author's own design. Its files are not part of this repository;
without them the interface uses the Windows system font, and `npm run dist` asks you to confirm that with
`npm run dist -- --system-font` ([assets/fonts](assets/fonts/README.md)).

The Red Ghost name and logo are trademarks of their owner and are not covered by the MIT licence of the code.
The picture of the builder, `assets/matan-saban.jpg`, is not covered by it either: it stays his.
