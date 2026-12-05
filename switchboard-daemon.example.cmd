@echo off
rem Runs the switchboard daemon under the scheduled task "Switchboard Daemon"
rem (see install-task.ps1) and starts it again whenever it exits.
rem Copy to switchboard-daemon.cmd and fill in the paths.
cd /d "%~dp0"

rem Spelled out so the daemon never depends on what the task's environment
rem calls home.
set "SWITCHBOARD_DB=C:/Users/<you>/.claude/switchboard.db"
set "SWITCHBOARD_POLLER_STATE_DIR=C:/Users/<you>/.claude"
set "SWITCHBOARD_CLAUDE_DIR=C:/Users/<you>/.claude"

rem Optional peers; delete the lines you do not use.
set "SWITCHBOARD_CODEX_WS_URL=ws+unix://C:/Users/<you>/.codex/app-server-control/app-server-control.sock"
set "SWITCHBOARD_OPENCODE_URL=http://127.0.0.1:4747"

:run
echo %DATE% %TIME% starting bun main.ts>> supervisor.log
"C:\Users\<you>\.bun\bin\bun.exe" main.ts >> daemon.out.log 2>> daemon.err.log
echo %DATE% %TIME% bun exited with %ERRORLEVEL%>> supervisor.log
ping -n 4 127.0.0.1 > nul
goto run
