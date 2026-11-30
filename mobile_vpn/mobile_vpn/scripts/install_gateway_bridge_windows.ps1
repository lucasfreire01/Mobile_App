[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$taskName = 'SagaNexus Gateway Bridge'
$sourceDir = [IO.Path]::GetFullPath($PSScriptRoot)
$installDir = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'))
$parentDir = [IO.Path]::GetFullPath((Split-Path -Parent $installDir))
$stageDir = Join-Path $parentDir ('.staging-' + [guid]::NewGuid())
$backupDir = Join-Path $parentDir ('.backup-' + [guid]::NewGuid())
$taskBackupPath = Join-Path $parentDir ('.task-' + [guid]::NewGuid() + '.xml')
$published = $false
$taskCreated = $false
$taskWasBackedUp = $false
$firewallRulesCreated = @()

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $args = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath
  $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $args -Wait -PassThru
  exit $process.ExitCode
}

function Set-PrivateAcl([string]$path) {
  $acl = Get-Acl -LiteralPath $path
  $acl.SetAccessRuleProtection($true, $false)
  $acl.Access | ForEach-Object { [void]$acl.RemoveAccessRule($_) }
  foreach ($identity in @('SYSTEM', 'BUILTIN\Administrators', "$env:USERDOMAIN\$env:USERNAME")) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $path -AclObject $acl
}

function Configure-BridgeNetworking {
  $internet = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1 | ForEach-Object { Get-NetAdapter -InterfaceIndex $_.ifIndex })
  $ethernet = @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.ifIndex -ne $internet.ifIndex -and $_.HardwareInterface -and $_.Name -notmatch 'Wi-?Fi|Wireless|VPN|Virtual|vEthernet|Docker|WSL|Hyper-V' })
  if ($internet.Count -ne 1 -or $ethernet.Count -ne 1) { throw 'Não foi possível identificar as interfaces de internet e Ethernet.' }
  $share = New-Object -ComObject HNetCfg.HNetShare
  $props = @{}
  foreach ($connection in @($share.EnumEveryConnection())) {
    $props[$share.NetConnectionProps($connection).Guid.ToString().Trim('{}').ToLowerInvariant()] = $connection
  }
  $internetGuid = (Get-NetAdapter -InterfaceIndex $internet.ifIndex).InterfaceGuid.ToString('B').Trim('{}').ToLowerInvariant()
  $ethernetGuid = $ethernet.InterfaceGuid.ToString('B').Trim('{}').ToLowerInvariant()
  if (-not $props.ContainsKey($internetGuid) -or -not $props.ContainsKey($ethernetGuid)) { throw 'Interfaces não encontradas no ICS.' }
  $internetConfig = $share.NetSharingConfiguration($props[$internetGuid])
  $ethernetConfig = $share.NetSharingConfiguration($props[$ethernetGuid])
  $internetWasEnabled = $internetConfig.SharingEnabled
  $ethernetWasEnabled = $ethernetConfig.SharingEnabled
  try {
    $internetConfig.EnableSharing(0)
    $ethernetConfig.EnableSharing(1)
    Remove-NetFirewallRule -Group 'SagaNexus Gateway Bridge' -ErrorAction SilentlyContinue
    foreach ($rule in @(@{ Name = 'SagaNexus Gateway Bridge Discovery'; Ports = '8787'; Protocol = 'TCP' }, @{ Name = 'SagaNexus Gateway Bridge Relay'; Ports = '8800-8863'; Protocol = 'TCP' })) {
      New-NetFirewallRule -DisplayName $rule.Name -Group 'SagaNexus Gateway Bridge' -Direction Inbound -Action Allow -Protocol $rule.Protocol -LocalPort $rule.Ports -Profile Private | Out-Null
      $firewallRulesCreated += $rule.Name
    }
  } catch {
    if (-not $internetWasEnabled) { $internetConfig.DisableSharing() }
    if (-not $ethernetWasEnabled) { $ethernetConfig.DisableSharing() }
    throw
  }
}

try {
  $required = @('node.exe', 'gateway_lan_bridge.ts', 'bridge_pairing_relay.ts', 'uninstall_gateway_bridge_windows.ps1')
  foreach ($name in $required) {
    $source = Join-Path $sourceDir $name
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Arquivo obrigatório ausente: $name" }
    if ((Get-Item -LiteralPath $source).Length -le 0) { throw "Arquivo obrigatório vazio: $name" }
  }
  foreach ($command in @('ssh.exe', 'ssh-keyscan.exe')) {
    if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { throw "OpenSSH obrigatório não encontrado: $command" }
  }

  New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
  New-Item -ItemType Directory -Path $stageDir | Out-Null
  Set-PrivateAcl $stageDir
  foreach ($name in $required) { Copy-Item -LiteralPath (Join-Path $sourceDir $name) -Destination (Join-Path $stageDir $name) -Force }
  foreach ($name in $required) {
    $copy = Join-Path $stageDir $name
    if (-not (Test-Path -LiteralPath $copy -PathType Leaf) -or (Get-Item -LiteralPath $copy).Length -le 0) { throw "Validação pós-cópia falhou: $name" }
  }
  & (Join-Path $stageDir 'node.exe') '--version' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Node inválido no pacote.' }

  Configure-BridgeNetworking

  $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($existingTask) {
    Export-ScheduledTask -TaskName $taskName | Set-Content -LiteralPath $taskBackupPath -Encoding UTF8
    $taskWasBackedUp = $true
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  }

  if (Test-Path -LiteralPath $installDir -PathType Container) { Move-Item -LiteralPath $installDir -Destination $backupDir }
  Move-Item -LiteralPath $stageDir -Destination $installDir
  $published = $true
  Set-PrivateAcl $installDir

  $action = New-ScheduledTaskAction -Execute (Join-Path $installDir 'node.exe') -Argument 'gateway_lan_bridge.ts'
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  $taskCreated = $true
  Start-ScheduledTask -TaskName $taskName
  Write-Output "Ponte instalada em $installDir"
}
catch {
  if ($taskCreated) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue }
  foreach ($ruleName in $firewallRulesCreated) { Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue }
  if ($published -and (Test-Path -LiteralPath $installDir)) { Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $backupDir) { Move-Item -LiteralPath $backupDir -Destination $installDir -Force -ErrorAction SilentlyContinue }
  if ($taskWasBackedUp -and (Test-Path -LiteralPath $taskBackupPath)) {
    Register-ScheduledTask -TaskName $taskName -Xml (Get-Content -LiteralPath $taskBackupPath -Raw) -Force -ErrorAction SilentlyContinue | Out-Null
  }
  throw
}
finally {
  if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $taskBackupPath) { Remove-Item -LiteralPath $taskBackupPath -Force -ErrorAction SilentlyContinue }
}
