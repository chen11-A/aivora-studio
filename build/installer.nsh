; AIVORA Studio v4 Windows x64, current user. The stock upgrade invokes the
; *old* uninstaller, which can recursively remove the previous installation.
; Check the actual final target (including silent /D) before that happens.
; Keep this SHA-256 file whitelist aligned with the Windows v4 package and legacy 2.x/3.0 files.
!macro AivoraStop reason
  SetErrorLevel 2
  MessageBox MB_OK|MB_ICONSTOP "${reason}$\r$\n$INSTDIR" /SD IDOK
  Quit
!macroend

!macro AivoraKeepData
  ${GetParameters} $0
  ${GetOptions} $0 "--delete-app-data" $1
  ${IfNot} ${Errors}
  ${OrIf} ${isDeleteAppData}
    !insertmacro AivoraStop "此安装包仅更换程序，不能删除用户资料。"
  ${EndIf}
  ClearErrors
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  !insertmacro AivoraKeepData
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $0 != ""
  ${OrIf} $installMode != "CurrentUser"
  ${OrIf} ${isForAllUsers}
  ${OrIf} ${UAC_IsInnerInstance}
    !insertmacro AivoraStop "此内测包仅限当前用户安装，不能替换全机安装。请保留旧安装及作品。"
  ${EndIf}
!macroend

!macro customUnInit
  !insertmacro AivoraKeepData
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    !define AIVORA_PREFIX "un."
  !else
    !define AIVORA_PREFIX ""
  !endif
  Var AivoraMode

  ; $0 is the relative directory (empty or ending in a backslash). Walk only
  ; known directories. Never recurse into other people's folders or junctions.
  Function ${AIVORA_PREFIX}AivoraWalk
    ClearErrors
    FindFirst $1 $2 "$INSTDIR\$0*"
    IfErrors unsafe
    again:
      StrCmp $2 "" done
      StrCmp $2 "." next
      StrCmp $2 ".." next
      StrCmp $AivoraMode "empty" unsafe
      StrCpy $3 "$0$2"
      StrCpy $4 "$INSTDIR\$3"
      System::Call 'kernel32::GetFileAttributesW(w r4) i.r5'
      IntOp $5 $5 & 0x410
      IntCmp $5 16 folder 0 unsafe
      ; Attribute mask must be zero (ordinary file), never a reparse point.
      StrCmp $3 "${APP_EXECUTABLE_FILENAME}" owned
      StrCmp $3 "${UNINSTALL_FILENAME}" owned
      StrCmp $3 "LICENSE" owned
      StrCmp $3 "LICENSE.electron.txt" owned
      StrCmp $3 "LICENSES.chromium.html" owned
      StrCmp $3 "version" owned
      StrCmp $3 "chrome_100_percent.pak" owned
      StrCmp $3 "chrome_200_percent.pak" owned
      StrCmp $3 "chrome_elf.dll" owned
      StrCmp $3 "d3dcompiler_47.dll" owned
      StrCmp $3 "dxcompiler.dll" owned
      StrCmp $3 "dxil.dll" owned
      StrCmp $3 "ffmpeg.dll" owned
      StrCmp $3 "icudtl.dat" owned
      StrCmp $3 "libEGL.dll" owned
      StrCmp $3 "libGLESv2.dll" owned
      StrCmp $3 "resources.pak" owned
      StrCmp $3 "snapshot_blob.bin" owned
      StrCmp $3 "v8_context_snapshot.bin" owned
      StrCmp $3 "vk_swiftshader.dll" owned
      StrCmp $3 "vk_swiftshader_icd.json" owned
      StrCmp $3 "vulkan-1.dll" owned
      StrCmp $3 "resources\app.asar" owned
      ${If} $AivoraMode == "legacy"
        StrCmp $3 "resources\default_app.asar" unsafe
      ${EndIf}
      StrCmp $3 "resources\default_app.asar" owned
      StrCmp $3 "resources\app-update.yml" owned
      StrCmp $3 "resources\elevate.exe" owned
      StrCmp $3 "resources\.gitkeep" owned
      StrCmp $3 "resources\CANDIDATE.json" owned
      StrCmp $3 "resources\RELEASE.json" owned
      StrCmp $3 "resources\MEDIA-NOTICE.txt" owned
      StrCmp $3 "resources\mcp\entry.cjs" owned
      StrCmp $3 "resources\speech\qwen-local.py" owned
      StrCmp $3 "resources\speech\README.md" owned
      StrCmp $3 "resources\fonts\NotoSansCJK-Regular.ttc" owned
      StrCmp $3 "resources\fonts\OFL-1.1-LICENSE.txt" owned
      StrCmp $3 "resources\media\ffmpeg.exe" owned
      StrCmp $3 "resources\media\ffprobe.exe" owned
      StrCmp $3 "resources\audio\manifest.json" owned
      StrCmp $3 "resources\audio\LICENSES.md" owned
      StrCmp $3 "resources\audio\licenses\effacestudios-CC0.txt" owned
      StrCmp $3 "resources\audio\music\music-01a63f6d5d85.ogg" owned
      StrCmp $3 "resources\audio\music\music-0274474ab7c4.ogg" owned
      StrCmp $3 "resources\audio\music\music-0a80523107eb.ogg" owned
      StrCmp $3 "resources\audio\music\music-be6017f6ca71.ogg" owned
      StrCmp $3 "resources\audio\music\music-c8cdb7affbe1.ogg" owned
      StrCmp $3 "resources\audio\music\music-cc2f5e437e63.ogg" owned
      StrCmp $3 "resources\audio\music\music-e94185587d78.ogg" owned
      StrCmp $3 "locales\af.pak" owned
      StrCmp $3 "locales\am.pak" owned
      StrCmp $3 "locales\ar.pak" owned
      StrCmp $3 "locales\bg.pak" owned
      StrCmp $3 "locales\bn.pak" owned
      StrCmp $3 "locales\ca.pak" owned
      StrCmp $3 "locales\cs.pak" owned
      StrCmp $3 "locales\da.pak" owned
      StrCmp $3 "locales\de.pak" owned
      StrCmp $3 "locales\el.pak" owned
      StrCmp $3 "locales\en-GB.pak" owned
      StrCmp $3 "locales\en-US.pak" owned
      StrCmp $3 "locales\es-419.pak" owned
      StrCmp $3 "locales\es.pak" owned
      StrCmp $3 "locales\et.pak" owned
      StrCmp $3 "locales\fa.pak" owned
      StrCmp $3 "locales\fi.pak" owned
      StrCmp $3 "locales\fil.pak" owned
      StrCmp $3 "locales\fr.pak" owned
      StrCmp $3 "locales\gu.pak" owned
      StrCmp $3 "locales\he.pak" owned
      StrCmp $3 "locales\hi.pak" owned
      StrCmp $3 "locales\hr.pak" owned
      StrCmp $3 "locales\hu.pak" owned
      StrCmp $3 "locales\id.pak" owned
      StrCmp $3 "locales\it.pak" owned
      StrCmp $3 "locales\ja.pak" owned
      StrCmp $3 "locales\kn.pak" owned
      StrCmp $3 "locales\ko.pak" owned
      StrCmp $3 "locales\lt.pak" owned
      StrCmp $3 "locales\lv.pak" owned
      StrCmp $3 "locales\ml.pak" owned
      StrCmp $3 "locales\mr.pak" owned
      StrCmp $3 "locales\ms.pak" owned
      StrCmp $3 "locales\nb.pak" owned
      StrCmp $3 "locales\nl.pak" owned
      StrCmp $3 "locales\pl.pak" owned
      StrCmp $3 "locales\pt-BR.pak" owned
      StrCmp $3 "locales\pt-PT.pak" owned
      StrCmp $3 "locales\ro.pak" owned
      StrCmp $3 "locales\ru.pak" owned
      StrCmp $3 "locales\sk.pak" owned
      StrCmp $3 "locales\sl.pak" owned
      StrCmp $3 "locales\sr.pak" owned
      StrCmp $3 "locales\sv.pak" owned
      StrCmp $3 "locales\sw.pak" owned
      StrCmp $3 "locales\ta.pak" owned
      StrCmp $3 "locales\te.pak" owned
      StrCmp $3 "locales\th.pak" owned
      StrCmp $3 "locales\tr.pak" owned
      StrCmp $3 "locales\uk.pak" owned
      StrCmp $3 "locales\ur.pak" owned
      StrCmp $3 "locales\vi.pak" owned
      StrCmp $3 "locales\zh-CN.pak" owned
      StrCmp $3 "locales\zh-TW.pak" owned
      Goto unknown
    folder:
      StrCmp $3 "locales" descend
      StrCmp $3 "resources" descend
      StrCmp $3 "resources\mcp" descend
      ${If} $AivoraMode == "legacy"
        StrCmp $3 "resources\speech" unsafe
      ${EndIf}
      StrCmp $3 "resources\speech" descend
      StrCmp $3 "resources\fonts" descend
      StrCmp $3 "resources\media" descend
      StrCmp $3 "resources\audio" descend
      StrCmp $3 "resources\audio\licenses" descend
      StrCmp $3 "resources\audio\music" descend
    unknown:
      ; Only the new uninstaller leaves unrecognized entries untouched.
      StrCmp $AivoraMode "legacy" unsafe next
    descend:
      Push $0
      Push $1
      Push $3
      StrCpy $0 "$3\"
      Call ${AIVORA_PREFIX}AivoraWalk
      Pop $3
      Pop $1
      Pop $0
      !ifdef BUILD_UNINSTALLER
        ${If} $AivoraMode == "remove"
          RMDir "$INSTDIR\$3"
        ${EndIf}
      !endif
      Goto next
    owned:
      ; A path matching a program file is not proof of ownership. Keep a
      ; receipt outside the install tree. Stop before modifying any files if
      ; a name has been reused since installation. Legacy releases lack it.
      StrCmp $AivoraMode "legacy" next
      ${StdUtils.HashFile} $5 "SHA2-256" "$INSTDIR\$3"
      StrLen $6 $5
      StrCmp $6 64 0 changed
      !ifndef BUILD_UNINSTALLER
        ${If} $AivoraMode == "record"
          ClearErrors
          WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}\AivoraFilesV1" "$3" "$5"
          IfErrors changed
          Goto next
        ${EndIf}
      !endif
      ReadRegStr $6 HKCU "${INSTALL_REGISTRY_KEY}\AivoraFilesV1" "$3"
      StrCmp $6 $5 0 changed
      !ifdef BUILD_UNINSTALLER
        ${If} $AivoraMode == "remove"
          ClearErrors
          Delete "$INSTDIR\$3"
          IfErrors busy
        ${EndIf}
      !endif
    next:
      FindNext $1 $2
      Goto again
    done:
      FindClose $1
      ClearErrors
      Return
    !ifdef BUILD_UNINSTALLER
      busy:
        !insertmacro AivoraStop "程序文件被占用或无法移除。请关闭程序后重试。"
    !endif
    unsafe:
      !insertmacro AivoraStop "安装目录含其他文件、链接或无法核对。请先备份作品。首次安装请选择空目录，旧版升级前请将个人资料移到安装目录外。"
    changed:
      !insertmacro AivoraStop "无法核对程序文件 $3 或文件已被替换。为保护同名资料，已停止操作。请先备份并核对文件。"
  FunctionEnd

  Function ${AIVORA_PREFIX}AivoraCheckTarget
    !insertmacro AivoraKeepData
    StrCmp $installMode "CurrentUser" 0 invalid
    StrCpy $0 "$INSTDIR" 2 1
    StrCmp $0 ":\" 0 invalid
    StrLen $0 "$INSTDIR"
    IntCmp $0 3 invalid invalid 0
    ; Leave room for nested package filenames in legacy MAX_PATH installers.
    IntCmp $0 190 0 0 invalid
    StrCpy $0 "$INSTDIR"
    System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r1, p 0) i.r2'
    StrCmp $2 0 invalid
    StrCmp $1 "$INSTDIR" 0 invalid
    StrCmp $0 "$DOCUMENTS" invalid
    StrCmp $0 "$APPDATA" invalid
    StrCmp $0 "$LOCALAPPDATA" invalid
    StrCmp $0 "$PROFILE" invalid
    ancestors:
      StrCmp $0 "$DOCUMENTS\AIVORA Studio 作品" invalid
      StrCmp $0 "$DOCUMENTS\AIVORA Studio Projects v4" invalid
      StrCmp $0 "$APPDATA\${APP_PACKAGE_NAME}" invalid
      StrCmp $0 "$APPDATA\${PRODUCT_FILENAME}" invalid
      StrCmp $0 "$APPDATA\com.aivora.studio" invalid
      StrCmp $0 "$APPDATA\AIVORA Studio" invalid
      StrCmp $0 "$APPDATA\AIVORA Studio v4" invalid
      System::Call 'kernel32::GetFileAttributesW(w r0) i.r1 ?e'
      Pop $2
      ${If} $1 = -1
        StrCmp $2 2 parent
        StrCmp $2 3 parent invalid
      ${EndIf}
      IntOp $1 $1 & 0x410
      StrCmp $1 16 0 invalid
      IfFileExists "$0\project.db" invalid
      IfFileExists "$0\project.v4.sqlite" invalid
      IfFileExists "$0\runtime.v4.sqlite" invalid
      IfFileExists "$0\app-data\global.db" invalid
    parent:
      ${GetParent} "$0" $0
      StrLen $1 $0
      IntCmp $1 3 ready ready ancestors
    ready:
      ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
      ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      !ifdef UNINSTALL_REGISTRY_KEY_2
        ${If} $1 == ""
          ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
        ${EndIf}
      !endif
      ${If} $0 == ""
        !ifdef BUILD_UNINSTALLER
          Goto invalid
        !else
          StrCmp $1 "" 0 invalid
          StrCpy $AivoraMode "empty"
          CreateDirectory "$INSTDIR"
        !endif
      ${Else}
        ; Do not let /D redirect a registered uninstall to a different folder.
        StrCmp $0 "$INSTDIR" 0 invalid
        ${If} $1 != '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
        ${AndIf} $1 != '"$INSTDIR\${UNINSTALL_FILENAME}"'
          Goto invalid
        ${EndIf}
        IfFileExists "$INSTDIR\resources\app.asar" 0 invalid
        IfFileExists "$INSTDIR\${UNINSTALL_FILENAME}" 0 invalid
        ; Exclusive write-open fails while an image is running. Never kill it.
        StrCpy $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        System::Call 'kernel32::CreateFileW(w r0, i 0x40000000, i 0, p 0, i 3, i 0, p 0) p.r1'
        ${If} $1 = -1
          !insertmacro AivoraStop "请先保存作品并关闭 AIVORA Studio，再重试。无法独占程序文件，已停止操作。"
        ${EndIf}
        System::Call 'kernel32::CloseHandle(p r1)'
        StrCpy $AivoraMode "protected"
        !ifndef BUILD_UNINSTALLER
          ; Missing proof means the old uninstaller might delete everything.
          ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "AivoraSelectiveRemovalV1"
          ${If} $0 == ""
            StrCpy $AivoraMode "legacy"
          ${Else}
            ${StdUtils.HashFile} $1 "SHA2-256" "$INSTDIR\${UNINSTALL_FILENAME}"
            StrLen $2 $1
            StrCmp $2 64 0 invalid
            StrCmp $1 $0 0 invalid
          ${EndIf}
        !endif
      ${EndIf}
      StrCpy $0 ""
      Call ${AIVORA_PREFIX}AivoraWalk
      Return
    invalid:
      !insertmacro AivoraStop "安装位置与登记不符、路径过长或含作品和用户配置。请选择本机独立空目录，升级请沿用原安装位置。"
  FunctionEnd
!macroend

; This hook is after the directory page but before uninstallOldVersion.
; The uninstaller's early running check is before HKCU selection, so defer
; that check to the uninstall section, after final target resolution.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    Call AivoraCheckTarget
  !endif
!macroend

!macro customUnInstallCheck
  ${If} ${Errors}
  ${OrIf} $R0 != 0
  ${OrIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    !insertmacro AivoraStop "旧程序未完整卸载，已停止覆盖。请检查旧安装。"
  ${EndIf}
!macroend

!macro customInstall
  StrCpy $AivoraMode "record"
  StrCpy $0 ""
  Call AivoraWalk
  ${StdUtils.HashFile} $0 "SHA2-256" "$INSTDIR\${UNINSTALL_FILENAME}"
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "AivoraSelectiveRemovalV1" "$0"
!macroend

!macro customRemoveFiles
  Call un.AivoraCheckTarget
  SetOutPath "$TEMP"
  StrCpy $AivoraMode "remove"
  StrCpy $0 ""
  Call un.AivoraWalk
  ; Only an empty directory can be removed. No wildcard deletion.
  RMDir "$INSTDIR"
  ClearErrors
!macroend
