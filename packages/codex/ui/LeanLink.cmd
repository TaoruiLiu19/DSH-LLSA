@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "llNode="
set "llCodex="
for %%I in (node.exe) do set "llNode=%%~$PATH:I"
for %%I in (codex.exe) do set "llCodex=%%~$PATH:I"
if not defined llNode for /f "delims=" %%D in ('%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$r=$null; foreach($p in (Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime.*')){ if(($null -eq $r -or [version]$p.Version -gt [version]$r.Version) -and (Test-Path -LiteralPath (Join-Path $p.InstallLocation 'dependencies\node\bin\node.exe'))){$r=$p} }; if($r){Join-Path $r.InstallLocation 'dependencies\node\bin\node.exe'}"') do set "llNode=%%D"
if not defined llCodex for /f "delims=" %%D in ('%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$p=Get-AppxPackage -Name 'OpenAI.Codex'; if($p){Join-Path $p.InstallLocation 'app\resources\codex.exe'}"') do set "llCodex=%%D"
if not defined llNode (
  echo 未找到 Node.js。请检查本机 Codex 配套运行时或 Node.js 24。
  pause
  exit /b 1
)
if defined llCodex for %%D in ("%llCodex%") do set "PATH=%%~dpD;%PATH%"
for %%D in ("%llNode%") do set "PATH=%%~dpD;%PATH%"
"%llNode%" "%~dp0review.mjs"
set "leanlinkExit=%errorlevel%"
echo.
pause
endlocal & exit /b %leanlinkExit%
