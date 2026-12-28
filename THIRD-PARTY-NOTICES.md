# Third-party notices

AI-Shift is distributed together with the software below. Build and test tools (esbuild, Vite,
TypeScript, playwright-core and others) are not part of what is distributed.

## In the app

| Component | Version | Licence | Where it is used |
|---|---|---|---|
| [Electron](https://www.electronjs.org/) | 45.8.2 | MIT | the application runtime |
| Chromium, Node.js and the other parts inside Electron | as in Electron 45.8.2 | several (BSD-3-Clause, MIT and others) | inside the runtime |
| [koffi](https://koffi.dev/) and its binary package `@koromix/koffi-win32-x64` | 3.4.0 | MIT | calls to the Windows API |
| [Preact](https://preactjs.com/) | 11.3.0 | MIT | the interface (bundled into the renderer) |

The full texts for Chromium and the parts inside it are in `LICENSES.chromium.html`, which every
Electron distribution carries next to the executable, together with Electron's own licence
(`LICENSE.electron.txt` in the installed app).

## In the installer

The installer and the uninstaller are NSIS programs, made with the installer script of
electron-builder. They hold these parts, as electron-builder brings them:

| Component | Version | Licence | What it does there |
|---|---|---|---|
| [NSIS](https://nsis.sourceforge.io/) and its plug-ins System and nsExec | 3.12 | [zlib/libpng](https://nsis.sourceforge.io/License) | the two programs themselves |
| [electron-builder](https://github.com/electron-userland/electron-builder), its installer script | 26.18.0 | MIT | the steps of an installation |
| [StdUtils](https://github.com/lordmulder/stdutils), a plug-in | 1.1.4 | LGPL 2.1 or later | reads the command line, starts the app at the end |
| [Nsis7z](https://nsis.sourceforge.io/Nsis7z_plug-in), a plug-in made from [7-Zip](https://www.7-zip.org/) | 19.00 | LGPL 2.1 or later, as 7-Zip | unpacks the app |
| [SpiderBanner](https://nsis.sourceforge.io/SpiderBanner_plug-in), a plug-in | not stated | its page names none of its own; the site is under zlib/libpng unless it says otherwise | the window that shows the progress |
| [WinShell](https://nsis.sourceforge.io/WinShell_plug-in), a plug-in | not stated | "Freeware", says its page | the entry in the start menu |

StdUtils and Nsis7z are files of their own inside the installer, which loads them while it runs. The
source code of StdUtils and of 7-Zip is at the addresses above, and the page of Nsis7z says where its
own is. The full text of the LGPL 2.1 is in `LICENSES.chromium.html` too, because parts of Chromium are
under the same licence.

## Copyright notices

- Electron: Copyright (c) Electron contributors. Copyright (c) 2013-2020 GitHub Inc.
- koffi: Copyright (C) 2026 Niels Martignène
- Preact: Copyright (c) 2015-present Jason Miller
- NSIS: Copyright (C) 1999-2026 Contributors
- electron-builder: Copyright (c) 2015 Loopline Systems
- StdUtils: Copyright (C) 2004-2018 LoRd_MuldeR
- Nsis7z: Copyright (c) 1999-2016 Igor Pavlov, Nik Medved, Marek Mizanin, Stuart Welch
- SpiderBanner: by Jason Ross (JasonFriday13)
- WinShell: by Anders

## The MIT License (Electron, koffi, Preact, electron-builder)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial
portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT
LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
