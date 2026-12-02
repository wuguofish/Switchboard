# install-task.ps1 - registers the scheduled task "Switchboard Daemon".
# Run from an elevated PowerShell, as the user the daemon should run as.
#
# The task runs switchboard-daemon.cmd as that user with an S4U logon: no
# stored password, no console, started at boot. Running as the user is what
# lets the daemon reach sockets that are open to that user only, such as the
# Codex app-server control socket.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Definition
$name = 'Switchboard Daemon'

if (-not (Test-Path (Join-Path $repo 'switchboard-daemon.cmd'))) {
    throw 'switchboard-daemon.cmd not found: copy switchboard-daemon.example.cmd and fill in the paths first'
}

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c switchboard-daemon.cmd' -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Switchboard daemon, run as the user' -Force | Out-Null
Start-ScheduledTask -TaskName $name

Write-Host "scheduled task '$name' registered and started"
