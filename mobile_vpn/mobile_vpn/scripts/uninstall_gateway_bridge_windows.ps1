$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath
  $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru
  exit $process.ExitCode
}

$taskName = 'SagaNexus Gateway Bridge'
$installDir = Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

Get-NetFirewallRule -DisplayName 'SagaNexus Gateway *' -ErrorAction SilentlyContinue |
  Remove-NetFirewallRule -ErrorAction SilentlyContinue

if (Test-Path $installDir) {
  Remove-Item $installDir -Recurse -Force
}

$parent = Split-Path $installDir -Parent
if (Test-Path $parent -PathType Container -and -not (Get-ChildItem $parent -Force -ErrorAction SilentlyContinue)) {
  Remove-Item $parent -Force -ErrorAction SilentlyContinue
}

Write-Output 'SagaNexus Gateway Bridge removido.'
