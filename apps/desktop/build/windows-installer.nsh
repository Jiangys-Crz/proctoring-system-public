!include "${PROJECT_DIR}\build\windows-prerequisites.nsh"

!ifndef BUILD_UNINSTALLER
  Var proctorInstalledFile

  Function ProctorVerifyInstalledFile
    Pop $proctorInstalledFile
    StrCpy $R2 3
  proctor_try_installed_file:
    StrCpy $R1 0
    ClearErrors
    FileOpen $R0 "$INSTDIR\$proctorInstalledFile" r
    IfErrors proctor_retry_installed_file
    FileSeek $R0 0 END $R1
    IfErrors proctor_close_installed_file
    FileClose $R0
    ${If} $R1 > 0
      Return
    ${EndIf}
    Goto proctor_retry_installed_file
  proctor_close_installed_file:
    FileClose $R0
  proctor_retry_installed_file:
    IntOp $R2 $R2 - 1
    ${If} $R2 > 0
      Sleep 400
      Goto proctor_try_installed_file
    ${EndIf}
    DetailPrint "无法读取客户端安装文件：$INSTDIR\$proctorInstalledFile"
    MessageBox MB_OK|MB_ICONSTOP "客户端安装未完成，以下文件缺失、为空或无法读取：$\r$\n$INSTDIR\$proctorInstalledFile$\r$\n$\r$\n请检查磁盘空间、安全软件的隔离记录及安装目录权限，再运行同一个安装包。" /SD IDOK
    SetErrorLevel 2
    Quit
  FunctionEnd

  !macro ProctorCheckElectronFile FILENAME
    Push "${FILENAME}"
    Call ProctorVerifyInstalledFile
  !macroend

  !macro customInstall
    ; electron-builder's last-resort direct extraction may ignore errors.
    ; Check the selected payload before the finish page or forced relaunch.
    !insertmacro ProctorCheckElectronFile "${APP_EXECUTABLE_FILENAME}"
    !insertmacro ProctorCheckElectronFile "ffmpeg.dll"
    !insertmacro ProctorCheckElectronFile "icudtl.dat"
    !insertmacro ProctorCheckElectronFile "resources.pak"
    !insertmacro ProctorCheckElectronFile "snapshot_blob.bin"
    !insertmacro ProctorCheckElectronFile "v8_context_snapshot.bin"
    !insertmacro ProctorCheckElectronFile "resources\app.asar"
    !insertmacro ProctorCheckElectronFile "resources\security\token-probe.exe"
    !insertmacro ProctorCheckElectronFile "resources\security\elevate-client.exe"
    !insertmacro ProctorCheckElectronFile "resources\security\screen-control-guard.exe"
    !insertmacro ProctorCheckElectronFile "resources\security\inventory-probe.exe"
    !insertmacro ProctorCheckElectronFile "resources\security\screen-capture.exe"
    !insertmacro ProctorCheckElectronFile "resources\ffmpeg\ffmpeg.exe"
  !macroend
!endif
