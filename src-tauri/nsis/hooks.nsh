; Orion Studio NSIS Installer Hooks
; Included by Tauri v2 bundler's installer.nsi right after StrFunc.nsh.
;
; Responsibilities:
; 1. Honor explicit /ORIONDIR="<dir>" passed by the in-app updater even after
;    MultiUser.nsh's MULTIUSER_INIT resets $INSTDIR on installMode="both".
; 2. Self-heal older in-app updaters (v1.6.2-v1.6.5) that mistakenly passed
;    /CURRENTUSER on AllUsers installs because MUI_LANGDLL_DISPLAY creates
;    HKCU\Software\orionstudio\Orion Studio ("Installer Language").
; 3. After installing into the authoritative $INSTDIR, cleanly remove any
;    stale duplicate Orion Studio binary/uninstaller and duplicate Uninstall
;    registry entries from the other scope (HKCU vs HKLM) or previous directory.
; 4. Repair/deduplicate Desktop, Start Menu, and Taskbar pinned shortcuts so
;    no stale shortcut ever relaunches an old version.
; 5. Keep HKCU\...\Run\Orion Studio (Launch at Startup) synced to the new path
;    if auto-start is already enabled.

Var OrionPrevSameScopeDir
Var OrionExplicitTargetDir
Var OrionOtherScopeDir
Var OrionCleanCandidateDir
Var OrionNormA
Var OrionNormB
Var OrionHasPrimaryStartMenu
Var OrionHasPrimaryDesktop

; Strip surrounding double quotes and trailing backslash (except drive root like "C:\").
!macro OrionNormalizeDir VAR
  !define OrionNormUid ${__LINE__}
  Push $0
  Push $1

  ; Strip leading quote
  StrCpy $0 ${VAR} 1
  ${If} $0 == '"'
    StrCpy ${VAR} ${VAR} "" 1
  ${EndIf}

  ; Strip trailing quote
  StrCpy $0 ${VAR} 1 -1
  ${If} $0 == '"'
    StrCpy ${VAR} ${VAR} -1
  ${EndIf}

  ; Strip trailing backslashes while length > 3 (preserve "C:\")
  orion_norm_slash_${OrionNormUid}:
  StrLen $1 ${VAR}
  ${If} $1 > 3
    StrCpy $0 ${VAR} 1 -1
    ${If} $0 == "\"
      StrCpy ${VAR} ${VAR} -1
      Goto orion_norm_slash_${OrionNormUid}
    ${EndIf}
  ${EndIf}

  Pop $1
  Pop $0
  !undef OrionNormUid
!macroend

; Best-effort, non-aborting shutdown of a running duplicate executable via Restart Manager.
!macro OrionTryCloseExe EXE_PATH
  ${If} ${FileExists} "${EXE_PATH}"
    Push $R0
    Push $0
    Push $1
    Push $2
    Push $3
    !insertmacro RestartManager_StartSession $R0
    ${If} $R0 != ""
      !insertmacro RestartManager_RegisterFile $R0 "${EXE_PATH}"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        ${If} $0 = ${ERROR_MORE_DATA}
          System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
        ${EndIf}
      ${EndIf}
      !insertmacro RestartManager_EndSession $R0
    ${EndIf}
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    Pop $R0
  ${EndIf}
!macroend

; Delete a single file immediately, falling back to Delete /REBOOTOK only if locked.
!macro OrionDeleteFileSafe FILE_PATH
  ${If} ${FileExists} "${FILE_PATH}"
    Delete "${FILE_PATH}"
    ${If} ${FileExists} "${FILE_PATH}"
      Delete /REBOOTOK "${FILE_PATH}"
    ${EndIf}
  ${EndIf}
!macroend

; Safely clean up a stale duplicate installation directory if it differs from $INSTDIR
; and actually contains Orion Studio's binary or uninstaller.
; Never deletes recursively (RMDir without /r) and never touches $INSTDIR.
!macro OrionCleanupStaleInstallDir RAW_DIR
  StrCpy $OrionCleanCandidateDir "${RAW_DIR}"
  !insertmacro OrionNormalizeDir $OrionCleanCandidateDir

  StrCpy $OrionNormA $INSTDIR
  !insertmacro OrionNormalizeDir $OrionNormA

  ${If} $OrionCleanCandidateDir != ""
  ${AndIf} $OrionCleanCandidateDir != $OrionNormA
    ; Require an actual Orion Studio executable or uninstaller to be present before touching anything.
    StrCpy $OrionNormB "0"
    ${If} ${FileExists} "$OrionCleanCandidateDir\${MAINBINARYNAME}.exe"
      StrCpy $OrionNormB "1"
    ${ElseIf} ${FileExists} "$OrionCleanCandidateDir\uninstall.exe"
      StrCpy $OrionNormB "1"
    ${EndIf}

    ${If} $OrionNormB == "1"
      !insertmacro OrionTryCloseExe "$OrionCleanCandidateDir\${MAINBINARYNAME}.exe"
      !insertmacro OrionDeleteFileSafe "$OrionCleanCandidateDir\${MAINBINARYNAME}.exe"

      ${If} $OldMainBinaryName != ""
      ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
        !insertmacro OrionDeleteFileSafe "$OrionCleanCandidateDir\$OldMainBinaryName"
      ${EndIf}

      !insertmacro OrionDeleteFileSafe "$OrionCleanCandidateDir\uninstall.exe"

      ; Only removes the directory if it is completely empty (protects shared custom folders).
      RMDir "$OrionCleanCandidateDir"
    ${EndIf}
  ${EndIf}
!macroend

; Update an existing shortcut in-place to target $INSTDIR\${MAINBINARYNAME}.exe + AUMID.
!macro OrionRepairShortcutIfExists LNK_PATH
  ${If} ${FileExists} "${LNK_PATH}"
    !insertmacro SetShortcutTarget "${LNK_PATH}" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "${LNK_PATH}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; 1. Record any previous install directory in the currently selected scope before
  ;    installer.nsi overwrites SHCTX\${MANUPRODUCTKEY}.
  ReadRegStr $OrionPrevSameScopeDir SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $OrionPrevSameScopeDir == ""
    ReadRegStr $OrionPrevSameScopeDir SHCTX "${UNINSTKEY}" "InstallLocation"
  ${EndIf}
  !insertmacro OrionNormalizeDir $OrionPrevSameScopeDir

  ; 2. If the in-app updater explicitly passed /ORIONDIR="<dir>", restore $INSTDIR
  ;    because MultiUser.nsh's MULTIUSER_INIT unconditionally overwrites $INSTDIR
  ;    and NSIS strips /D= from $CMDLINE.
  ClearErrors
  ${GetOptions} $CMDLINE "/ORIONDIR=" $OrionExplicitTargetDir
  ${IfNot} ${Errors}
  ${AndIf} $OrionExplicitTargetDir != ""
    !insertmacro OrionNormalizeDir $OrionExplicitTargetDir
    StrCpy $OrionNormA $INSTDIR
    !insertmacro OrionNormalizeDir $OrionNormA
    ${If} $OrionExplicitTargetDir != ""
    ${AndIf} $OrionExplicitTargetDir != $OrionNormA
      Push $R8
      StrCpy $R8 $INSTDIR
      StrCpy $INSTDIR $OrionExplicitTargetDir
      SetOutPath $INSTDIR
      ; Clean up the empty folder created by `SetOutPath $INSTDIR` right before this hook.
      RMDir "$R8"
      Pop $R8
    ${EndIf}
  ${Else}
    ; 3. Backward-compatibility self-healing for v1.6.2-v1.6.5 updaters:
    ;    Those versions treated HKCU\Software\orionstudio\Orion Studio (created by
    ;    MUI_LANGDLL_DISPLAY for "Installer Language") as a per-user install and passed
    ;    /CURRENTUSER on custom-path AllUsers installations.
    ${If} $UpdateMode = 1
    ${AndIf} $MultiUser.InstallMode == "CurrentUser"
      ${If} $MultiUser.Privileges == "Admin"
      ${OrIf} $MultiUser.Privileges == "Power"
        Push $R0
        Push $R1
        Push $R2
        Push $R8
        ReadRegStr $R0 HKCU "${MANUPRODUCTKEY}" ""
        ReadRegStr $R1 HKCU "${UNINSTKEY}" "UninstallString"
        ${If} $R0 == ""
        ${AndIf} $R1 == ""
          ReadRegStr $R2 HKLM "${MANUPRODUCTKEY}" ""
          ${If} $R2 == ""
            ReadRegStr $R2 HKLM "${UNINSTKEY}" "InstallLocation"
          ${EndIf}
          !insertmacro OrionNormalizeDir $R2
          ${If} $R2 != ""
            StrCpy $R8 $INSTDIR
            StrCpy $MultiUser.InstallMode "AllUsers"
            SetShellVarContext all
            StrCpy $INSTDIR $R2
            StrCpy $OrionPrevSameScopeDir $R2
            SetOutPath $INSTDIR
            RMDir "$R8"
          ${EndIf}
        ${EndIf}
        Pop $R8
        Pop $R2
        Pop $R1
        Pop $R0
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $R0

  ; 1. Clean up previous same-scope install directory if the user relocated the app.
  !insertmacro OrionCleanupStaleInstallDir $OrionPrevSameScopeDir

  ; 2. Remove stale duplicate installations from the opposite scope and legacy default paths,
  ;    along with duplicate Add/Remove Programs entries and duplicate/stale shortcuts.
  ${If} $MultiUser.InstallMode == "AllUsers"
    ; Clean any per-user registry-recorded install paths.
    ReadRegStr $OrionOtherScopeDir HKCU "${MANUPRODUCTKEY}" ""
    !insertmacro OrionCleanupStaleInstallDir $OrionOtherScopeDir

    ReadRegStr $OrionOtherScopeDir HKCU "${UNINSTKEY}" "InstallLocation"
    !insertmacro OrionCleanupStaleInstallDir $OrionOtherScopeDir

    ; Switch temporarily to current user context to inspect per-user default folders & shortcuts.
    SetShellVarContext current
    !insertmacro OrionCleanupStaleInstallDir "$LOCALAPPDATA\${PRODUCTNAME}"
    !insertmacro OrionCleanupStaleInstallDir "$LOCALAPPDATA\Programs\${PRODUCTNAME}"

    ; Also clean default Program Files path if AllUsers is installed to a custom directory.
    ${If} ${RunningX64}
      !insertmacro OrionCleanupStaleInstallDir "$PROGRAMFILES64\${PRODUCTNAME}"
    ${Else}
      !insertmacro OrionCleanupStaleInstallDir "$PROGRAMFILES\${PRODUCTNAME}"
    ${EndIf}

    ; Remove duplicate per-user Uninstall entry and install-path default value
    ; (preserving HKCU "Installer Language").
    DeleteRegKey HKCU "${UNINSTKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" ""

    ; Check and repair Public (AllUsers) shortcuts first.
    SetShellVarContext all
    StrCpy $OrionHasPrimaryStartMenu "0"
    StrCpy $OrionHasPrimaryDesktop "0"
    ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      StrCpy $OrionHasPrimaryStartMenu "1"
      !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      StrCpy $OrionHasPrimaryDesktop "1"
      !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Deduplicate or repair CurrentUser shortcuts and Taskbar pin.
    SetShellVarContext current
    ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      ${If} $OrionHasPrimaryStartMenu == "1"
        Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      ${Else}
        !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}

    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      ${If} $OrionHasPrimaryDesktop == "1"
        Delete "$DESKTOP\${PRODUCTNAME}.lnk"
      ${Else}
        !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}

    !insertmacro OrionRepairShortcutIfExists "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${PRODUCTNAME}.lnk"

    ; Restore AllUsers context.
    SetShellVarContext all
  ${Else}
    ; CurrentUser mode: clean legacy/sibling per-user default folders if different from $INSTDIR.
    SetShellVarContext current
    !insertmacro OrionCleanupStaleInstallDir "$LOCALAPPDATA\${PRODUCTNAME}"
    !insertmacro OrionCleanupStaleInstallDir "$LOCALAPPDATA\Programs\${PRODUCTNAME}"

    ; Repair existing CurrentUser shortcuts and Taskbar pin.
    StrCpy $OrionHasPrimaryStartMenu "0"
    StrCpy $OrionHasPrimaryDesktop "0"
    ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      StrCpy $OrionHasPrimaryStartMenu "1"
      !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      StrCpy $OrionHasPrimaryDesktop "1"
      !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}

    !insertmacro OrionRepairShortcutIfExists "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${PRODUCTNAME}.lnk"

    ; If elevated (typical for Windows Admin accounts under RequestExecutionLevel highest),
    ; also remove any stale AllUsers installation, HKLM Uninstall entry, and Public shortcuts.
    ${If} $MultiUser.Privileges == "Admin"
    ${OrIf} $MultiUser.Privileges == "Power"
      ReadRegStr $OrionOtherScopeDir HKLM "${MANUPRODUCTKEY}" ""
      !insertmacro OrionCleanupStaleInstallDir $OrionOtherScopeDir

      ReadRegStr $OrionOtherScopeDir HKLM "${UNINSTKEY}" "InstallLocation"
      !insertmacro OrionCleanupStaleInstallDir $OrionOtherScopeDir

      ${If} ${RunningX64}
        !insertmacro OrionCleanupStaleInstallDir "$PROGRAMFILES64\${PRODUCTNAME}"
      ${Else}
        !insertmacro OrionCleanupStaleInstallDir "$PROGRAMFILES\${PRODUCTNAME}"
      ${EndIf}

      DeleteRegKey HKLM "${UNINSTKEY}"
      DeleteRegKey HKLM "${MANUPRODUCTKEY}"
      DeleteRegKey /ifempty HKLM "${MANUKEY}"

      SetShellVarContext all
      ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
        Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
        ${If} $OrionHasPrimaryStartMenu != "1"
          SetShellVarContext current
          CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
          !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
          SetShellVarContext all
        ${EndIf}
      ${EndIf}

      ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
        Delete "$DESKTOP\${PRODUCTNAME}.lnk"
        ${If} $OrionHasPrimaryDesktop != "1"
          SetShellVarContext current
          CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
          !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
          SetShellVarContext all
        ${EndIf}
      ${EndIf}

      SetShellVarContext current
    ${EndIf}
  ${EndIf}

  ; 3. Keep Windows Launch-at-Startup pointing to the newly installed executable if enabled.
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${If} $R0 != ""
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  ${EndIf}

  Pop $R0
!macroend
