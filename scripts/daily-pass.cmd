@echo off
rem Shared Brain OS daily pass.
rem
rem This is what Codex's scheduled automation used to do and stopped doing on
rem 2026-08-12 when its quota ran out: refresh session telemetry, then run the
rem deciding maintenance pass with the project-registry sync. Nothing here was
rem scheduled before, which is why the brain went eight days without a pass.
rem
rem The pass is stamped "Antigravity" while Antigravity holds Codex's role
rem (config.policy.councilSecondVoice). Hand the role back by flipping that
rem config value and swapping --antigravity for the default here.
rem
rem Output appends to tmp\daily-pass.log, which is git-ignored and is NOT the
rem governed logs\ audit trail.

setlocal
rem ROOT is the repo folder this script sits in, so it runs from any home folder.
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
set LOG=%ROOT%\tmp\daily-pass.log

cd /d "%ROOT%" || exit /b 1
if not exist "%ROOT%\tmp" mkdir "%ROOT%\tmp"

echo ==== start %DATE% %TIME% ====>> "%LOG%"

call npm.cmd run telemetry:ingest:claude -- lookbackHours=48 maxFiles=200 >> "%LOG%" 2>&1
echo -- claude ingest exit %ERRORLEVEL% >> "%LOG%"

call npm.cmd run telemetry:ingest:codex -- lookbackHours=48 maxFiles=200 >> "%LOG%" 2>&1
echo -- codex ingest exit %ERRORLEVEL% >> "%LOG%"

call npm.cmd run telemetry:ingest:antigravity -- lookbackHours=48 maxFiles=200 >> "%LOG%" 2>&1
echo -- antigravity ingest exit %ERRORLEVEL% >> "%LOG%"

call npm.cmd run dream -- --decide --project-sync --antigravity >> "%LOG%" 2>&1
set PASS=%ERRORLEVEL%
echo -- dream pass exit %PASS% >> "%LOG%"

echo ==== end %DATE% %TIME% ====>> "%LOG%"
exit /b %PASS%
