; ==================================================================
; 自定义 NSIS 脚本
; electron-builder 默认从 build/installer.nsh 载入（见 scheme.json 的 nsis.include），
; 因此不需要在 electron.builder.json 里额外声明。
;
; 为什么需要它：
; 5.4.0 及更早客户端的自动更新走 spawnSilentInstaller，以 `/S /D=<dir>` 启动本安装包。
; 但本项目是 assisted installer（oneClick: false），「运行应用」只挂在完成页上由用户勾选；
; 静默安装时完成页不显示，installSection.nsh 的默认分支也不会自动启动。
; 于是软件退出后屏幕上什么都没有，用户以为升级失败（其实可能已经装好了）。
;
; customInstall 在「应用文件复制 + 卸载项 + 快捷方式」全部完成之后被调用，
; 这里补三件事（都不弹窗、不需要用户交互）：
;   1. 静默安装时自动拉起新版本，带 --updated 便于客户端识别更新后的首次启动
;   2. 写安装结果日志到 %TEMP%\honghu-update\nsis-install.log
;      —— 与客户端 pendingDir() 同一目录，方便重启后排查「/D= 是否指错目录」
;   3. 留一份安装包本体到 userData\update-base\base-<版本>.exe，
;      —— 首次安装 / 手动下载安装的用户本地没有基准包，靠这一份补上，
;         下次更新才能走差分而不是全量下载 325MB
;
; 刻意不在这里 kill 旧进程：electron-builder 的 CHECK_APP_RUNNING 在静默模式下
; 会走 MessageBox 的 /SD IDOK 自动 taskkill；重复实现反而可能误杀用户手动开着的实例。
; 也不在这里 SetSilent：手动双击安装包时仍应保留正常的安装向导与完成页。
; ==================================================================

; ${GetFileName}（FileFunc）用来取安装包自身的文件名：用户下载的安装包可能被浏览器
; 改名（“xxx (1).exe”），不能按 artifactName 写死再 Rename
!include "FileFunc.nsh"

!macro customInstall
  ; ---------- 1. 安装结果日志 ----------
  ; 放 TEMP 而不是 $INSTDIR：装在 Program Files 且 asInvoker 时安装目录可能不可写
  CreateDirectory "$TEMP\honghu-update"
  ClearErrors
  FileOpen $R8 "$TEMP\honghu-update\nsis-install.log" a
  IfErrors hh_install_log_done
    FileWrite $R8 "=== NSIS install finished ===$\r$\n"
    FileWrite $R8 "version: ${VERSION}$\r$\n"
    FileWrite $R8 "installDir: $INSTDIR$\r$\n"
    FileWrite $R8 "exe: $INSTDIR\${APP_EXECUTABLE_FILENAME}$\r$\n"
    ${If} ${Silent}
      FileWrite $R8 "mode: silent (auto update)$\r$\n"
    ${Else}
      FileWrite $R8 "mode: interactive$\r$\n"
    ${EndIf}
    FileWrite $R8 "build: ${__DATE__} ${__TIME__}$\r$\n"
    FileWrite $R8 "$\r$\n"
    FileClose $R8
  hh_install_log_done:
  ClearErrors

  ; ---------- 2. 静默安装结束自动拉起应用 ----------
  ; 只在静默模式做：手动安装仍由完成页的「运行」复选框决定，避免重复启动。
  ; 与 electron-builder 的 StartApp 一致用 StdUtils.ExecShellAsUser，
  ; 保证以当前登录用户身份启动（提权安装器不会把应用拉成管理员进程）。
  ; 客户端本身有单实例锁，即使后续又启动一次也只会把窗口唤到前台，不会真的双开。
  ${If} ${Silent}
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
  ${EndIf}

  ; ---------- 3. 留一份安装包本体，供下次差分更新复用 ----------
  ; 目标目录 / 文件名必须与客户端保持一致：
  ;   app.getPath('userData') = %APPDATA%\鸿鹄易学, 见 electron.builder.json 的 productName
  ;   fileName = base-<版本>.exe，见 tasks/updater.ts 的 keepAsDiffBase()
  ; 只有目标不存在时才复制：
  ;   自动更新时客户端已经把 pending 里的包硬链接到同一路径了，而 $EXEPATH 此刻
  ;   正是那个文件本身 —— 覆盖等于截断正在运行的安装程序，会直接把安装搞坏。
  ; 没有 blockmap 时客户端不会拿它做差分（拼装结果无法校验），但能作为候选基准，
  ; 且客户端启动时会按数量清理，不会无限堆积。
  ; 注意 $APPDATA 指向运行安装程序的用户；若以管理员身份安装，会落到管理员配置目录，
  ; 客户端读不到（不影响安装本身）。
  ;
  ; 每一步都要查错误码并写日志：这段以前是「静默 try」的写法，复制/重命名失败了
  ; 也什么都不说，只在 userData 下留一个空目录 —— 用户和开发者都只能看到
  ; 「下次更新又是整包下载」，完全无从下手。
  StrCpy $1 "skipped"
  ${IfNot} ${FileExists} "$APPDATA\鸿鹄易学\update-base\base-${VERSION}.exe"
    ClearErrors
    CreateDirectory "$APPDATA\鸿鹄易学\update-base"
    ${If} ${Errors}
      StrCpy $1 "mkdir-failed: $APPDATA\鸿鹄易学\update-base"
      Goto hh_base_log
    ${EndIf}

    ; CopyFiles 的第二个参数只能是目录，且会保留源文件名（用户下载后可能改名，
    ; 不能写死 artifactName），所以先落到目录再重命名成客户端约定的名字。
    ; 安装包本体刚跑完、可能还被杀软/索引器短暂占用，失败重试一次再放弃。
    ${GetFileName} "$EXEPATH" $0
    StrCpy $2 0
  hh_base_copy:
    ClearErrors
    CopyFiles /SILENT "$EXEPATH" "$APPDATA\鸿鹄易学\update-base"
    IfErrors hh_base_copy_retry hh_base_copy_ok
  hh_base_copy_retry:
    IntOp $2 $2 + 1
    ${If} $2 < 2
      Sleep 800
      Goto hh_base_copy
    ${EndIf}
    StrCpy $1 "copy-failed: $EXEPATH"
    Goto hh_base_log
  hh_base_copy_ok:
    ClearErrors
    Rename "$APPDATA\鸿鹄易学\update-base\$0" "$APPDATA\鸿鹄易学\update-base\base-${VERSION}.exe"
    IfErrors hh_base_rename_failed hh_base_ok
  hh_base_rename_failed:
    ; 拷过来的名字客户端不认，留着只是白占一份安装包的空间
    Delete "$APPDATA\鸿鹄易学\update-base\$0"
    StrCpy $1 "rename-failed: $0"
    Goto hh_base_log
  hh_base_ok:
    StrCpy $1 "ok"
  ${EndIf}

hh_base_log:
  ; 追加到同一份安装日志：客户端日志里看不到安装器这一段，出问题时只有这里能定位
  ClearErrors
  FileOpen $R8 "$TEMP\honghu-update\nsis-install.log" a
  IfErrors hh_base_log_done
    FileWrite $R8 "diff-base: $1$\r$\n"
    FileWrite $R8 "$\r$\n"
    FileClose $R8
  hh_base_log_done:
  ClearErrors
!macroend
