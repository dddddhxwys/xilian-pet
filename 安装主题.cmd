@echo off
rem ============================================================
rem  Xilian Companion Theme - one-click installer
rem
rem  Usage: double-click this file.
rem  NOTE: Intentionally ASCII-ONLY (comments included).
rem ============================================================

rem Keep ! in paths. Read ERRORLEVEL outside the parenthesized block.
setlocal DisableDelayedExpansion
cd /d "%~dp0"

set "THEME_LOG=%~dp0install-theme-log.txt"

if defined THEME_TEE goto :work
set "THEME_TEE=1"
chcp 65001 >nul
echo ============================================================
echo  Xilian Companion Theme installer
echo.
echo  Output is captured to install-theme-log.txt and shown below
echo  when finished.
echo ============================================================
echo.
call "%~f0" %* > "%THEME_LOG%" 2>&1
set "CODE=%ERRORLEVEL%"
type "%THEME_LOG%"
echo.
if not "%CODE%"=="0" (
  echo [setup-theme] FAILED ^(exit %CODE%^) - see messages above.
) else (
  echo [setup-theme] DONE - restart DSH to enable the theme.
)
echo [setup-theme] Full log saved to: %THEME_LOG%
echo.
if "%~1"=="" (
  echo Press any key to close this window...
  pause >nul
)
exit /b %CODE%

:work

chcp 65001 >nul

echo ==== xilian companion theme installer ====
echo time : %DATE% %TIME%
echo script: %~f0
echo cwd  : %CD%
echo.

set "PET_NODE="
call "%~dp0tools\find-node.cmd"

if defined PET_ZIP_RUN exit /b 1

if not defined PET_NODE (
  echo [ERROR] No Node runtime found on this machine.
  echo   Please install and open DSH once, then run this script again.
  exit /b 1
)

echo [setup-theme] node: %PET_NODE%
echo.

"%PET_NODE%" "tools\setup-theme.mjs" %*
exit /b %ERRORLEVEL%
