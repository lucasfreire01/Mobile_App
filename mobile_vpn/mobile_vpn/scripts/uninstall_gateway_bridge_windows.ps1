[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$taskName = 'SagaNexus Gateway Bridge'
$installDir = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'))

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath
  $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru
  exit $process.ExitCode
}

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
Remove-NetFirewallRule -Group 'SagaNexus Gateway Bridge' -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $installDir -PathType Container) {
  Remove-Item -LiteralPath $installDir -Recurse -Force
}

Write-Output 'Ponte SagaNexus removida.'
