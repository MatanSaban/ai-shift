; What AI-Shift's installer and uninstaller do beyond electron-builder's template. The template is compiled
; twice, once for each of them (BUILD_UNINSTALLER). scripts/after-pack.mjs writes a small file per build that
; includes this one and adds the names (SHORTCUT, LOGIN_ITEM, DATA_FOLDER, CLAUDE_PROFILE, and what the automatic
; continue calls its things in the Claude Code folder) and the list of installed files.
;
; The rules:
;   - another program can have AI-Shift's name, its folder, its shortcut. An install folder is used only when it is
;     empty or AI-Shift's own, and no program is started that is not proven to be AI-Shift (isOurs). Shortcuts and
;     the "start with Windows" entry are changed or deleted only when they start the exe in this folder
;   - a running AI-Shift is asked to quit. One that hangs, and gives no answer for 20 s, is ended by Chromium
;     (src/main/commands.ts)
;   - the uninstaller deletes the files that the installer brought, by name, and folders only when they are
;     empty. No recursive delete: a link inside a folder can never lead it to somebody else's files
;   - the user's data is not deleted from here. After a Yes the app itself does it (--remove-data,
;     src/main/commands.ts), while it is still installed; a silent uninstall keeps the data

!include LogicLib.nsh
!include FileFunc.nsh
!include Win\COM.nsh

!define APP_EXE "$INSTDIR\${PRODUCT_FILENAME}.exe"
!define DATA_DIR "$LOCALAPPDATA\${DATA_FOLDER}"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define RUN_STATE_KEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

; The template leaves a copy of the installer in %LOCALAPPDATA%\<package name>-updater, for electron-updater. AI-Shift
; has an updater of its own (src/main/update), which needs no copy (customInstall deletes it), and another program can
; own a folder of that name.
!undef APP_INSTALLER_STORE_FILE
!define APP_INSTALLER_STORE_FILE "${APP_ID}\installer.exe"

!ifdef BUILD_UNINSTALLER
  Var asked ; 1 = somebody is there to read a message
  Var deleteData
  Var claudeFolder ; where the Claude app keeps the profiles of added accounts
  Var stays ; what is left of the data on purpose, one path per line
  Var inClaudeCode ; 1 = something of the automatic continue is still in the Claude Code folder
  ; the template's own way to delete the folder stays unused (customRemoveFiles)
  !pragma warning disable 6010
!endif

!macro customHeader
  VIAddVersionKey /LANG=1033 "AppId" "${APP_ID}" ; what isOurs looks for

  ; ${U+200E} and ${U+200F} are marks that nobody sees. Without them the slash and the dots land at the wrong end.
  !pragma warning push
  !pragma warning disable 6030 ; electron-builder has already set these to the English texts for Hebrew
  LangString win7Required ${LANG_HEBREW} "נדרשת מערכת Windows 10 ומעלה."
  LangString x64WinRequired ${LANG_HEBREW} "נדרשת גרסת 64 סיביות של Windows."
  LangString installing ${LANG_HEBREW} "ההתקנה מתבצעת, נא להמתין...${U+200F}"
  LangString appCannotBeClosed ${LANG_HEBREW} "לא ניתן לסגור את ${PRODUCT_NAME}.$\r$\nיש לסגור אותו ידנית ואז לנסות שוב."
  LangString decompressionFailed ${LANG_HEBREW} "פתיחת הקבצים נכשלה. יש להפעיל שוב את תוכנית ההתקנה."
  LangString uninstallFailed ${LANG_HEBREW} "הסרת הגרסה הקודמת נכשלה. יש להפעיל שוב את תוכנית ההתקנה."
  LangString areYouSureToUninstall ${LANG_HEBREW} "להסיר את ${PRODUCT_NAME} מהמחשב?"
  !pragma warning pop

  !ifndef BUILD_UNINSTALLER
    LangString wrongFolder ${LANG_ENGLISH} "${PRODUCT_NAME} cannot be installed in this folder. It must be apart from the folder of its data."
    LangString wrongFolder ${LANG_HEBREW} "אי אפשר להתקין את ${PRODUCT_NAME} בתיקייה הזאת. היא חייבת להיות נפרדת מתיקיית הנתונים."
    LangString foreignFolder ${LANG_ENGLISH} "This folder already holds files that are not from ${PRODUCT_NAME}, so nothing was installed:$\r$\n$INSTDIR$\r$\n$\r$\nIf the files are not needed, delete or rename the folder and start the installer again. To install in another folder, start the installer in a Command Prompt with /D=C:\another\folder at the end."
    LangString foreignFolder ${LANG_HEBREW} "בתיקייה הזאת כבר יש קבצים שאינם של ${PRODUCT_NAME}, ולכן דבר לא הותקן:$\r$\n$INSTDIR$\r$\n$\r$\nאם הקבצים לא נחוצים, אפשר למחוק את התיקייה או לשנות את שמה, ולהפעיל שוב את תוכנית ההתקנה. כדי להתקין בתיקייה אחרת יש להפעיל את תוכנית ההתקנה בשורת הפקודה ולהוסיף בסוף:$\r$\n${U+200E}/D=C:\another\folder"
  !else
    LangString foreignFolder ${LANG_ENGLISH} "The program in this folder is not ${PRODUCT_NAME}, so nothing was removed:$\r$\n$INSTDIR"
    LangString foreignFolder ${LANG_HEBREW} "התוכנה שבתיקייה הזאת אינה ${PRODUCT_NAME}, ולכן דבר לא הוסר:$\r$\n$INSTDIR"
    LangString deleteDataToo ${LANG_ENGLISH} "Also delete my ${PRODUCT_NAME} data and sign-ins?$\r$\n$\r$\nYes: everything ${PRODUCT_NAME} saved on this PC is deleted: the settings, the logs, the sign-ins of the accounts that were connected in it, and the Codex conversations it opened in a terminal window. With the sign-in of a Claude account go its Claude settings, also ones that exist only there, and what Claude Code saved for it, for example the list of typed prompts and earlier versions of changed files.$\r$\nNo: all of it stays, and a later installation finds it again.$\r$\n$\r$\nThe folders of Claude and Codex themselves are never deleted. So a Claude account that was added in ${PRODUCT_NAME} stays signed in, in a folder of the Claude app. To remove that sign-in, close the Claude window of the account and delete its folder, ClaudeProfile-${CLAUDE_PROFILE} and a number, in:$\r$\n$claudeFolder"
    LangString deleteDataToo ${LANG_HEBREW} "למחוק גם את הנתונים וההתחברויות של ${PRODUCT_NAME}?$\r$\n$\r$\nכן: כל מה ש-${PRODUCT_NAME} שמר במחשב הזה יימחק: ההגדרות, היומנים, ההתחברויות של החשבונות שחוברו בו, ושיחות Codex שנפתחו דרכו בחלון טרמינל. יחד עם ההתחברות של חשבון Claude יימחקו הגדרות Claude שלו, גם כאלה שקיימות רק בו, ומה ש-Claude Code שמר בשבילו, למשל רשימת ההודעות שהוקלדו וגרסאות קודמות של קבצים ששונו.$\r$\nלא: הכול יישאר, והתקנה חוזרת תמצא אותו.$\r$\n$\r$\nהתיקיות של Claude ושל Codex עצמן לא נמחקות בשום מקרה. לכן חשבון Claude שנוסף דרך ${PRODUCT_NAME} נשאר מחובר, בתיקייה של אפליקציית Claude. כדי להסיר את ההתחברות הזאת יש לסגור את חלון Claude של החשבון ולמחוק את התיקייה שלו, ClaudeProfile-${CLAUDE_PROFILE} ומספר, מתוך:$\r$\n$claudeFolder"
    LangString dataLeft ${LANG_ENGLISH} "Not all of the data could be deleted, so ${PRODUCT_NAME} was not removed either. A program may still be using it.$\r$\n$\r$\nClose the open windows of Claude and Codex and try again. To keep the data instead, cancel, start the removal again and answer $\"No$\"."
    LangString dataLeft ${LANG_HEBREW} "לא כל הנתונים נמחקו, ולכן גם ${PRODUCT_NAME} לא הוסר. ייתכן שתוכנה עדיין משתמשת בהם.$\r$\n$\r$\nאפשר לסגור את החלונות הפתוחים של Claude ושל Codex ולנסות שוב. כדי להשאיר את הנתונים יש לבטל, להתחיל את ההסרה מחדש ולבחור $\"לא$\"."
    LangString dataOpen ${LANG_ENGLISH} "A terminal window that ${PRODUCT_NAME} opened on one of its accounts is still open, so nothing was deleted.$\r$\n$\r$\nClose the terminal windows of these accounts and try again. After Cancel, ${PRODUCT_NAME} and its data stay."
    LangString dataOpen ${LANG_HEBREW} "חלון טרמינל ש-${PRODUCT_NAME} פתח עם אחד החשבונות שלו עדיין פתוח, ולכן דבר לא נמחק.$\r$\n$\r$\nאפשר לסגור את חלונות הטרמינל של החשבונות האלה ולנסות שוב. אחרי ביטול, ${PRODUCT_NAME} והנתונים שלו נשארים כמו שהם."
    LangString dataRefused ${LANG_ENGLISH} "${PRODUCT_NAME} did not delete its data folder, because it cannot tell for sure what in it may be deleted:$\r$\n${DATA_DIR}$\r$\n$\r$\nNothing was removed. To remove ${PRODUCT_NAME} without its data, start the removal again and answer $\"No$\"."
    LangString dataRefused ${LANG_HEBREW} "${PRODUCT_NAME} לא מחק את תיקיית הנתונים שלו, כי אין ודאות מה בתוכה מותר למחוק:$\r$\n${DATA_DIR}$\r$\n$\r$\nדבר לא הוסר. כדי להסיר את ${PRODUCT_NAME} בלי הנתונים שלו יש להתחיל את ההסרה מחדש ולבחור $\"לא$\"."
    LangString dataStays ${LANG_ENGLISH} "The data was deleted. What stays are Claude conversations that are saved nowhere else, or files that are not from ${PRODUCT_NAME}:$\r$\n$\r$\n$stays"
    LangString dataStays ${LANG_HEBREW} "הנתונים נמחקו. נשארו שיחות Claude שלא שמורות בשום מקום אחר, או קבצים שאינם של ${PRODUCT_NAME}:$\r$\n$\r$\n$stays"
    LangString claudeCodeLeft ${LANG_ENGLISH} "Not everything that the automatic continue of ${PRODUCT_NAME} added to your Claude folder could be removed. Without ${PRODUCT_NAME} it does nothing, and you can delete it by hand.$\r$\n$\r$\nYour Claude folder is usually:$\r$\n$PROFILE\.claude$\r$\n$\r$\nWhat can still be in it:$\r$\nskills\${CONTINUE_PLUGIN}$\r$\n${HOOK_FOLDER}$\r$\n${SETTINGS_COPY}$\r$\nand in settings.json the hooks that name $\"${HOOK_FOLDER}$\""
    LangString claudeCodeLeft ${LANG_HEBREW} "לא היה אפשר להסיר מתיקיית Claude שלך את כל מה שההמשך האוטומטי של ${PRODUCT_NAME} הוסיף. בלי ${PRODUCT_NAME} זה לא עושה דבר, ואפשר למחוק את זה ביד.$\r$\n$\r$\nתיקיית Claude שלך היא בדרך כלל:$\r$\n$PROFILE\.claude$\r$\n$\r$\nמה שיכול עוד להיות בה:$\r$\nskills\${CONTINUE_PLUGIN}$\r$\n${HOOK_FOLDER}$\r$\n${SETTINGS_COPY}$\r$\nובתוך settings.json, פעולות (hooks) שמופיע בהן השם $\"${HOOK_FOLDER}$\""
  !endif
!macroend

; ---------------------------------------------------------------------------------------------- whose is it

; ANSWER = 1 when FILE is a program of this app, of any version: its version texts hold the app id. The exe gets it
; from scripts/after-pack.mjs, the uninstaller from customHeader. A name or a file name proves nothing.
!macro isOurs ANSWER FILE
  StrCpy ${ANSWER} 0
  StrCpy $0 "${FILE}"
  System::Call 'version::GetFileVersionInfoSizeW(w r0, p 0)i.r1'
  ${If} $1 > 0
    System::Alloc $1
    Pop $2
    System::Call 'version::GetFileVersionInfoW(w r0, i 0, i r1, p r2)'
    System::Call 'version::VerQueryValueW(p r2, w "\StringFileInfo\040904b0\AppId", *p.r3, *i.r4)i.r5'
    ${If} $5 <> 0
      System::Call 'kernel32::lstrcmpW(p r3, w "${APP_ID}")i.r5'
      ${If} $5 = 0
        StrCpy ${ANSWER} 1
      ${EndIf}
    ${EndIf}
    System::Free $2
  ${EndIf}
!macroend

; Another program where AI-Shift's exe should be: it is neither started nor replaced nor removed.
!macro refuseForeignProgram
  ${If} ${FileExists} "${APP_EXE}"
    !insertmacro isOurs $R0 "${APP_EXE}"
    ${If} $R0 == 0
      MessageBox MB_OK|MB_ICONSTOP "$(foreignFolder)" /SD IDOK
      !insertmacro giveUp
    ${EndIf}
  ${EndIf}
!macroend

; ANSWER = the program that a shortcut starts, "" when it cannot be read.
!macro shortcutTarget ANSWER LINK
  StrCpy ${ANSWER} ""
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${LINK}",${STGM_READ}).r2'
      ${If} $2 = 0
        ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,0)'
        StrCpy ${ANSWER} $3
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
!macroend

; $R0 = the exit code of the installed app, called with one of its switches (src/main/commands.ts); "foreign" =
; the exe is another program, and was not started.
!macro callApp SWITCH TIMEOUT
  !insertmacro isOurs $R0 "${APP_EXE}"
  ${If} $R0 == 1
    nsExec::Exec /TIMEOUT=${TIMEOUT} '"${APP_EXE}" ${SWITCH}'
    Pop $R0
  ${Else}
    StrCpy $R0 "foreign"
  ${EndIf}
!macroend

; The app adds 8 to its code when something of the automatic continue is still in the Claude Code folder. That is
; noted, and $R0 speaks for the rest again. Nothing else that callApp can answer lies between 8 and 15.
!macro noteClaudeCode
  ${If} $R0 >= 8
  ${AndIf} $R0 <= 15
    IntOp $R0 $R0 - 8
    StrCpy $inClaudeCode 1
  ${EndIf}
!macroend

; ------------------------------------------------------------------------------------------------- the start

; Exit code 2 = nothing was done.
!macro giveUp
  !ifndef BUILD_UNINSTALLER
    !insertmacro removeNewFolder
  !endif
  SetErrorLevel 2
  Quit
!macroend

; An update (src/main/update/install.ts: --force-run) that gives up after it has asked AI-Shift to quit: the program is
; started again when it is still there, because nobody else would do it. One that never quit is only shown by that.
!macro startAgain
  ${If} ${isForceRun}
    !insertmacro isOurs $R0 "${APP_EXE}"
    ${If} $R0 == 1
      ${StdUtils.ExecShellAsUser} $0 "${APP_EXE}" "open" ""
    ${EndIf}
  ${EndIf}
!macroend

; The template makes the install folder before anything here runs. A folder that was there before stays, also
; an empty one and a link.
!macro removeNewFolder
  SetOutPath $TEMP ; Windows does not remove the current folder of a process
  System::Call 'kernel32::GetProcessTimes(p -1, *l.r0, *l.r1, *l.r1, *l.r1)' ; $0 = this installer was started
  System::Call '*(i 0, l 0, l 0, l 0, i 0, i 0)p.r2'
  System::Call 'kernel32::GetFileAttributesExW(w "$INSTDIR", i 0, p r2)i.r3'
  System::Call '*$2(i, l.r1)' ; $1 = the folder was made
  System::Free $2
  ${If} $3 <> 0
  ${AndIf} $1 L>= $0
    RMDir "$INSTDIR"
  ${EndIf}
!macroend

; electron-builder's switch --delete-app-data removes folders of %APPDATA% that are named like the app, with
; everything in them. AI-Shift keeps nothing there, so what it would delete belongs to another program.
!macro refuseDeleteAppData
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    !insertmacro giveUp
  ${EndIf}
  ClearErrors
!macroend

; ANSWER = 1 when INNER is the folder OUTER or lies below it (both without a backslash at the end).
!macro isInside ANSWER INNER OUTER
  StrCpy ${ANSWER} 0
  StrLen $R8 "${OUTER}\"
  StrCpy $R9 "${INNER}\" $R8
  ${If} $R9 == "${OUTER}\"
    StrCpy ${ANSWER} 1
  ${EndIf}
!macroend

; The program and the data stay apart, whatever /D= says: deleting one must never reach the other. This compares
; names, so a link, a `subst` drive or a short name (PROGRA~1) gets past it. Nothing is lost that way either: a
; data folder with something in it is refused below, the app does not start in a data folder with other files
; in it (src/engine/dataFolder.ts), and the uninstaller deletes nothing but its own files.
!macro refuseWrongFolder
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .R1, p 0)'
  StrCpy $R2 $R1 1 -1
  ${If} $R2 == "\"
    StrCpy $R1 $R1 -1
  ${EndIf}
  !insertmacro isInside $R3 "$R1" "${DATA_DIR}"
  !insertmacro isInside $R4 "${DATA_DIR}" "$R1"
  ${If} $R3 == 1
  ${OrIf} $R4 == 1
    MessageBox MB_OK|MB_ICONSTOP "$(wrongFolder)" /SD IDOK
    !insertmacro giveUp
  ${EndIf}
  StrLen $R2 $R1
  ${If} $R2 > 2 ; not a whole drive
    StrCpy $INSTDIR $R1 ; the plain form: shortcuts and entries are compared with it
  ${EndIf}
!macroend

; The install folder is empty (or was not there), or it is AI-Shift's: the program in it is. Without the program, which
; an installation that was cut off can leave behind, every name in it has to be one that the installer brings.
!macro refuseForeignFolder
  !insertmacro refuseForeignProgram
  ${IfNot} ${FileExists} "${APP_EXE}"
    StrCpy $R1 0
    FindFirst $R2 $R3 "$INSTDIR\*.*"
    ${DoUntil} $R3 == ""
      !insertmacro isInstalledName $R4 $R3
      ${If} $R4 == 0
      ${AndIf} $R3 != "."
      ${AndIf} $R3 != ".."
      ${AndIf} $R3 != "${UNINSTALL_FILENAME}"
        StrCpy $R1 1
      ${EndIf}
      FindNext $R2 $R3
    ${Loop}
    FindClose $R2
    ${If} $R1 == 1
      MessageBox MB_OK|MB_ICONSTOP "$(foreignFolder)" /SD IDOK
      !insertmacro giveUp
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro customInit
  !insertmacro refuseDeleteAppData
  !insertmacro refuseWrongFolder
  !insertmacro refuseForeignFolder
!macroend

!macro customUnInit
  !insertmacro refuseDeleteAppData
  !insertmacro refuseForeignProgram ; again: the install folder comes from the registry since the last time
  StrCpy $asked 0
  StrCpy $deleteData 0
  StrCpy $inClaudeCode 0
  ; The template has switched to silent mode by now, so ask the command line whether somebody is there.
  ${GetParameters} $R0
  ${GetOptions} $R0 "/S" $R1
  ${If} ${Errors}
  ${AndIfNot} ${isUpdated}
  ${AndIf} ${FileExists} "${APP_EXE}" ; nothing else can delete the data
    StrCpy $asked 1
    ; as src/engine/claude/paths.ts: the Claude app from the store or the MSIX file has a folder of its own
    StrCpy $claudeFolder $LOCALAPPDATA
    FindFirst $R2 $R3 "$LOCALAPPDATA\Packages\Claude_*"
    ${If} $R3 != ""
      StrCpy $claudeFolder "$LOCALAPPDATA\Packages\$R3\LocalCache\Local"
    ${EndIf}
    FindClose $R2
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(deleteDataToo)" IDNO keepData
    StrCpy $deleteData 1
    keepData:
  ${EndIf}
  ClearErrors
!macroend

; Before the installer replaces the program and before the uninstaller removes it.
!macro customCheckAppRunning
  !insertmacro refuseForeignProgram
  ${If} ${FileExists} "${APP_EXE}"
    askToQuit:
    !insertmacro callApp "--quit" 40000
    ; Windows allows writing to an exe only when none of its processes is left. After a 0 all of them are on their way
    ; out, but on a PC that is busy it can take Windows more than a minute to clear them away: up to 3 minutes for that.
    ; The same after "timeout": on such a PC the 40 seconds can pass before the answer is there, although AI-Shift is on
    ; its way out already. After any other answer it is 10 seconds. (As text: a comparison of numbers takes "error" and
    ; "timeout" for 0.)
    StrCpy $R3 40
    ${If} $R0 == "0"
    ${OrIf} $R0 == "timeout"
      StrCpy $R3 720
    ${EndIf}
    StrCpy $R1 0
    ${Do}
      ClearErrors
      FileOpen $R2 "${APP_EXE}" a
      ${IfNot} ${Errors}
        FileClose $R2
        Goto notRunning
      ${EndIf}
      Sleep 250
      IntOp $R1 $R1 + 1
    ${LoopUntil} $R1 >= $R3
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY askToQuit
    !ifndef BUILD_UNINSTALLER
      !insertmacro startAgain
    !endif
    !insertmacro giveUp
    notRunning:
  ${EndIf}
  !ifndef BUILD_UNINSTALLER
    !insertmacro checkOldVersion
  !endif
  ClearErrors
!macroend

; ------------------------------------------------------------------------------------------------ installing

; Next the template starts the uninstaller that the registry names, to remove the version before. When that one,
; or the program beside it, is not AI-Shift any more, another program has taken the folder over: it is forgotten.
!macro checkOldVersion
  ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $R0 != ""
    !insertmacro GetInQuotes $R1 "$R0"
    !insertmacro isOurs $R2 "$R1"
    ${GetParent} "$R1" $R3
    ${If} $R2 == 1
    ${AndIf} ${FileExists} "$R3\${PRODUCT_FILENAME}.exe"
      !insertmacro isOurs $R2 "$R3\${PRODUCT_FILENAME}.exe"
    ${EndIf}
    ${If} $R2 == 0
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${EndIf}
  ${EndIf}
!macroend

; The version before could not be removed, and AI-Shift has quit by now. This is the template's own answer to that
; (handleUninstallResult in its installUtil.nsh) with two things more, both for an update: the message does not hold
; up a silent installer, and AI-Shift is started again.
!macro customUnInstallCheck
  ${If} ${Errors}
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return
  ${EndIf}
  ${If} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    !insertmacro startAgain
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

; $R1 = our shortcut, when it is one of the two; $R2 = the first name that is free.
!macro lookAtShortcut LINK
  ${If} ${FileExists} "${LINK}"
    !insertmacro shortcutTarget $R3 "${LINK}"
    ${If} $R3 == "${APP_EXE}"
      StrCpy $R1 "${LINK}"
    ${EndIf}
  ${ElseIf} $R2 == ""
    StrCpy $R2 "${LINK}"
  ${EndIf}
!macroend

; The template makes no shortcut at all (scripts/dist.mjs): it would write over one of the same name. AI-Shift has
; one, in the start menu.
!macro customInstall
  StrCpy $R1 ""
  StrCpy $R2 ""
  !insertmacro lookAtShortcut "$SMPROGRAMS\${SHORTCUT}.lnk"
  !insertmacro lookAtShortcut "$SMPROGRAMS\${SHORTCUT} 2.lnk"
  ${If} $R1 == ""
  ${AndIf} $R2 != ""
  ${AndIf} $keepShortcuts == "false" ; an update does not bring back a shortcut that the user deleted
    CreateShortCut "$R2" "${APP_EXE}" "" "${APP_EXE}" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$R2" "${APP_ID}"
  ${EndIf}
  StrCpy $launchLink "${APP_EXE}" ; what the template starts at the end: never a shortcut, which can be another program's

  ; the copy of the installer that the template leaves for electron-updater
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${StdUtils.GetParentPath} $R0 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$R0"
  ClearErrors
!macroend

; -------------------------------------------------------------------------------------------------- removing

!macro removeShortcut LINK
  !insertmacro shortcutTarget $R3 "${LINK}"
  ${If} $R3 == "${APP_EXE}"
    WinShell::UninstShortcut "${LINK}"
    Delete "${LINK}"
  ${EndIf}
!macroend

!macro removeLoginItem NAME
  ReadRegStr $R3 HKCU "${RUN_KEY}" "${NAME}"
  ${If} $R3 == '"${APP_EXE}"'
  ${OrIf} $R3 == "${APP_EXE}"
    DeleteRegValue HKCU "${RUN_KEY}" "${NAME}"
    DeleteRegValue HKCU "${RUN_STATE_KEY}" "${NAME}"
  ${EndIf}
!macroend

; $stays = what is still in the data folder after a removal that left something on purpose. Ten lines at most.
!macro listWhatStays
  StrCpy $stays ""
  StrCpy $R1 0
  FindFirst $R2 $R3 "${DATA_DIR}\*.*"
  ${DoUntil} $R3 == ""
    ${If} $R3 == "seats"
      FindFirst $R4 $R5 "${DATA_DIR}\seats\claude-*"
      ${DoUntil} $R5 == ""
        !insertmacro addWhatStays "${DATA_DIR}\seats\$R5\projects"
        FindNext $R4 $R5
      ${Loop}
      FindClose $R4
    ${ElseIf} $R3 != "."
    ${AndIf} $R3 != ".."
      !insertmacro addWhatStays "${DATA_DIR}\$R3"
    ${EndIf}
    FindNext $R2 $R3
  ${Loop}
  FindClose $R2
!macroend

!macro addWhatStays PATH
  IntOp $R1 $R1 + 1
  ${If} $R1 <= 10
    StrCpy $stays "$stays${PATH}$\r$\n"
  ${ElseIf} $R1 = 11
    StrCpy $stays "$stays..."
  ${EndIf}
!macroend

!macro customUnInstall
  ${If} $deleteData == 1
    removeData:
    StrCpy $inClaudeCode 0
    !insertmacro callApp "--remove-data" 180000
    !insertmacro noteClaudeCode
    ${If} $R0 == "7" ; done, with something left on purpose
      !insertmacro listWhatStays
      MessageBox MB_OK|MB_ICONINFORMATION "$(dataStays)"
    ${ElseIf} $R0 == "6" ; a terminal window is open
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(dataOpen)" IDRETRY removeData
      !insertmacro giveUp
    ${ElseIf} $R0 == "4" ; refused, and it would be again
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(dataRefused)"
      !insertmacro giveUp
    ${ElseIf} $R0 != "0"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(dataLeft)" IDRETRY removeData
      !insertmacro giveUp
    ${EndIf}
  ${EndIf}
  ; An update keeps the "start with Windows" entry and the shortcut: the exe is back at the same place in a moment.
  ${IfNot} ${isUpdated}
    !insertmacro removeLoginItem "${LOGIN_ITEM}"
    !insertmacro removeLoginItem "${LOGIN_ITEM} 2"
    !insertmacro callApp "--remove-hook" 60000 ; what the automatic continue added to Claude Code, when the data stays too
    !insertmacro noteClaudeCode
    ${If} $inClaudeCode == 1 ; also when only --remove-data said so: its record of what was added went with the data
    ${AndIf} $asked == 1
      MessageBox MB_OK|MB_ICONINFORMATION "$(claudeCodeLeft)"
    ${EndIf}
  ${EndIf}
  ${IfNot} ${isKeepShortcuts}
    !insertmacro removeShortcut "$SMPROGRAMS\${SHORTCUT}.lnk"
    !insertmacro removeShortcut "$SMPROGRAMS\${SHORTCUT} 2.lnk"
  ${EndIf}
  ClearErrors
!macroend

!macro customRemoveFiles
  SetOutPath $TEMP ; Windows does not remove the current folder of a process
  !insertmacro removeInstalledFiles
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  RMDir "$INSTDIR"
  ClearErrors
!macroend
