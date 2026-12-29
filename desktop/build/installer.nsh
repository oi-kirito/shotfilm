!macro customInit
  ; 始终以 D 盘作为向导初始目录，避免旧的 C 盘安装在覆盖安装时被静默继承。
  IfFileExists "D:\*.*" 0 +2
    StrCpy $INSTDIR "D:\ShotFilm"
!macroend

!macro customFinishPage
  Function StartApp
    ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\ShotFilm.exe" "open" ""
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend
