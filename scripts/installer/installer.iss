; ModelDock Windows 安装向导（Inno Setup 6）
; AppVersion 由 CI 传入：ISCC /DAppVersion=x.y.z scripts/installer/installer.iss
; 相对路径以本 .iss 所在目录（scripts/installer/）为基准解析，产物实际在仓库根 release/，故用 ..\..\ 前缀。
; 用户级安装（不需要管理员权限）：默认 %LOCALAPPDATA%\Programs\ModelDock，可自选路径；
; 写入用户 PATH、开始菜单/桌面快捷方式；卸载时先跑 modeldock uninstall --yes --purge 还原客户端并彻底清理（含配置与密钥）。
; 防火墙自动放行（2026-11）：安装/更新收尾检查「ModelDock (LAN)」入站放行规则——已有（含用户手动加的
; 任意放行规则）则零打扰；缺失时经 UAC 提权一次写入（拒绝/失败静默跳过不阻断，控制台一键放行与系统弹窗兜底）。
; 界面语言跟随系统显示语言：中文 Windows 显示简体中文，其余回退英文。
; 简体中文包内置在 scripts/installer/inno/lang/（Inno 默认发行不含中文）；来源为 Inno Setup 官方仓库
; issrc 的 Files/Languages/ChineseSimplified.isl（目标 Inno 6.5.0+，维护者 Kira），
; 升级 Inno 或需更新译文时从官方仓库同步覆盖该文件。

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{7E11C1BA-8F6E-4B44-9A0C-3F5B30D6B001}
AppName=ModelDock
AppVersion={#AppVersion}
AppPublisher=ModelDock
DefaultDirName={localappdata}\Programs\ModelDock
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
OutputDir=..\..\release
OutputBaseFilename=modeldock-{#AppVersion}-win32-x64-setup
SetupIconFile=..\..\release\modeldock.ico
UninstallDisplayIcon={app}\modeldock.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
; force：RM 关闭占用者直接强杀——无窗口托盘（NotifyIcon 隐藏窗口）收不到优雅关闭消息，
; yes 档必然 30s 超时后弹 Abort/Retry/Ignore 卡住安装（2026-10-28 用户实证）。
; 更新器已先行停网关停托盘，能锁住待换文件的只可能是自家残留进程，强杀无损；
; 1.4.3 的旧更新器不带 /FORCECLOSEAPPLICATIONS 命令行参数，此指令保证过渡那次更新同样顺滑。
CloseApplications=force
; 不弹语言选择框：按系统 UI 语言自动选择（中文系统 → 简体中文；无匹配 → [Languages] 第一项英文）
ShowLanguageDialog=no

[Languages]
Name: "english";           MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "inno\lang\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "..\..\release\modeldock-win32-x64.exe"; DestDir: "{app}"; DestName: "modeldock.exe"; Flags: ignoreversion
; 右下角托盘（csc 编译产物；构建侧编译失败时不存在该文件，跳过不报错）
Source: "..\..\release\ModelDockTray.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

[Icons]
; 快捷方式指向托盘程序（GUI 子系统，无黑窗）：双击 = 确保网关拉起 + 弹控制台 + 常驻托盘
Name: "{autoprograms}\ModelDock"; Filename: "{app}\ModelDockTray.exe"
Name: "{autodesktop}\ModelDock"; Filename: "{app}\ModelDockTray.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\ModelDockTray.exe"; Description: "{cm:LaunchProgram,ModelDock}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\modeldock.exe"; Parameters: "uninstall --yes --purge"; RunOnceId: "ModelDockUninstall"; Flags: runhidden

[Code]
const
  WM_SETTINGCHANGE = $001A;
  HWND_BROADCAST_WIN = $FFFF;  // Inno 6.4+ 预定义了 HWND_BROADCAST，此处换名避免冲突
  SMTO_ABORTIFHUNG = $0002;
  // 入站放行规则名（ASCII 稳定名；只管理这一条，用户手动加的规则不动）。program 定向 modeldock.exe，
  // 不限协议不限端口——LAN TCP 端口冲突顺延（8787→8788…）与 UDP 8787 beacon 一并覆盖。
  FirewallRuleName = 'ModelDock (LAN)';

// Inno 不预定义 SendMessageTimeout，显式从 user32 声明；换名避免与未来内置版本冲突。
// Unicode Inno 中 string 参数按 PWideChar 传入， lParam 直接声明为 string。
function SendMessageTimeoutW(hWnd: DWORD; Msg: DWORD; wParam: DWORD; lParam: string; fuFlags: DWORD; uTimeout: DWORD; var lpdwResult: DWORD): DWORD;
  external 'SendMessageTimeoutW@user32.dll stdcall';

procedure BroadcastEnvChange();
var
  Dummy: DWord;
begin
  SendMessageTimeoutW(HWND_BROADCAST_WIN, WM_SETTINGCHANGE, 0, 'Environment', SMTO_ABORTIFHUNG, 5000, Dummy);
end;

function GetUserPath(): String;
var
  Path: String;
begin
  if RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Path) then
    Result := Path
  else
    Result := '';
end;

procedure SetUserPath(Value: String);
begin
  if Value <> '' then
    RegWriteStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Value);
  BroadcastEnvChange();
end;

// 防火墙规则存在性（查询不需管理员）：netsh show 的 stdout 经 find 匹配规则名，管道退出码
// 即 find 的匹配结论（0=命中 / 1=无命中）——判断依据始终是 netsh 的输出内容（find 的语义
// 确定），netsh 自身 exit code 语义不稳、一并忽略。此前实现把输出落临时文件再用
// LoadStringFromFile 读回：Inno 6 Unicode 下该函数第二参数是 AnsiString，String 传入即
// 编译期 Type mismatch（v1.9.0 发布腿首曝），改管道匹配后不再触文件与类型转换。
function FirewallRuleExists(): Boolean;
var
  ResCode: Integer;
begin
  Result := False;
  if not Exec(ExpandConstant('{sys}\cmd.exe'),
    '/D /C netsh advfirewall firewall show rule name="' + FirewallRuleName + '" 2>nul | find "' + FirewallRuleName + '" >nul',
    '', SW_HIDE, ewWaitUntilTerminated, ResCode) then Exit;
  Result := (ResCode = 0);
end;

// 广谱检查：该 exe 是否已有任一启用的入站 Allow 规则（覆盖用户手动放行过的机器，如
// 在「允许应用通过防火墙」里加过的）。查询不需管理员；PowerShell 缺失/受限时按「无」处理
// （宁多弹一次 UAC 也不漏放行）。
function AnyAllowRuleForExe(ExePath: String): Boolean;
var
  ResCode: Integer;
begin
  Result := False;
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -ExecutionPolicy Bypass -Command "$f=Get-NetFirewallApplicationFilter -Program ''' + ExePath + ''' -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object {$_.Enabled -and $_.Direction -eq ''In'' -and $_.Action -eq ''Allow''}; if($f){exit 0}else{exit 1}"',
    '', SW_HIDE, ewWaitUntilTerminated, ResCode) then Exit;
  Result := (ResCode = 0);
end;

// 安装/更新收尾补放行：已有规则（自有或用户手动加的）零打扰；缺失时 UAC 提权一次「删旧+加新」
// （幂等并自愈旧路径规则）。UAC 被拒（1223）/失败/防火墙服务停用一律静默跳过，绝不阻断安装——
// 系统的「允许访问」弹窗机制仍在作兜底，控制台一键放行与 doctor 检查也会提示。
procedure EnsureFirewallRule();
var
  AppExe: String;
  ResCode: Integer;
begin
  AppExe := ExpandConstant('{app}\modeldock.exe');
  try
    if FirewallRuleExists() then
    begin
      Log('Firewall: rule "' + FirewallRuleName + '" exists, skip.');
      Exit;
    end;
    if AnyAllowRuleForExe(AppExe) then
    begin
      Log('Firewall: an allow rule for ' + AppExe + ' already exists, skip.');
      Exit;
    end;
    if ShellExec('runas', ExpandConstant('{sys}\cmd.exe'),
      '/C netsh advfirewall firewall delete rule name="' + FirewallRuleName + '" >nul 2>&1 & netsh advfirewall firewall add rule name="' + FirewallRuleName + '" dir=in action=allow program="' + AppExe + '" enable=yes profile=any remoteip=localsubnet',
      '', SW_HIDE, ewWaitUntilTerminated, ResCode) and (ResCode = 0) then
      Log('Firewall: allow rule added for ' + AppExe + '.')
    else
      Log('Firewall: elevated add skipped or failed (ResultCode=' + IntToStr(ResCode) + '); OS prompt remains as fallback.');
  except
    Log('Firewall: unexpected error in EnsureFirewallRule; ignored.');
  end;
end;

// 安装完成：把安装目录追加进用户 PATH（已存在则不动），并补防火墙放行。
// 两步互不短路——更新场景 PATH 已存在会走原来的早退分支，防火墙补写不能跟着被跳过。
procedure CurStepChanged(CurStep: TSetupStep);
var
  Path, AppDir: String;
begin
  if CurStep <> ssPostInstall then Exit;
  AppDir := ExpandConstant('{app}');
  Path := GetUserPath();
  if Pos(';' + Uppercase(AppDir) + ';', ';' + Uppercase(Path) + ';') = 0 then
  begin
    if Path <> '' then
      Path := Path + ';' + AppDir
    else
      Path := AppDir;
    SetUserPath(Path);
  end;
  EnsureFirewallRule();
end;

// 卸载：从用户 PATH 里摘掉安装目录（modeldock uninstall --yes --purge 已在 UninstallRun 还原客户端并彻底清理配置），
// 并试删自家防火墙规则——删除规则需管理员，用户级卸载大概率失败，忽略即可（孤儿规则指向已删
// exe 无害，重装时安装器先删后建自愈）；提权卸载时顺手清掉。
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Path, NewPath, Part, AppDir: String;
  I, Start, ResCode: Integer;
begin
  if CurUninstallStep <> usUninstall then Exit;
  Exec(ExpandConstant('{sys}\netsh.exe'),
    'advfirewall firewall delete rule name="' + FirewallRuleName + '"',
    '', SW_HIDE, ewWaitUntilTerminated, ResCode);
  AppDir := ExpandConstant('{app}');
  Path := GetUserPath();
  if Path = '' then Exit;
  NewPath := '';
  Start := 1;
  for I := 1 to Length(Path) + 1 do
  begin
    if (I > Length(Path)) or (Path[I] = ';') then
    begin
      Part := Copy(Path, Start, I - Start);
      if (Part <> '') and (Uppercase(Part) <> Uppercase(AppDir)) then
      begin
        if NewPath = '' then
          NewPath := Part
        else
          NewPath := NewPath + ';' + Part;
      end;
      Start := I + 1;
    end;
  end;
  if NewPath <> Path then
    SetUserPath(NewPath);
end;
