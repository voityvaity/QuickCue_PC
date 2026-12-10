; Use the verified icon as an explicit shortcut resource, not a possibly cached EXE icon.
; Electron-builder creates the normal shortcuts first. Respect its no-shortcut choices.
!macro quickCueRefreshLink LINK
  IfFileExists "${LINK}" 0 +4
    CreateShortCut "${LINK}" "$appExe" "" "$INSTDIR\resources\quickcue-shortcut-v2.ico" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
!macroend

!macro customInstall
  !insertmacro quickCueRefreshLink "$newDesktopLink"
  !insertmacro quickCueRefreshLink "$newStartMenuLink"
  System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
