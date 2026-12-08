$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath
  $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru
  exit $process.ExitCode
}

$taskName = 'SagaNexus Gateway Bridge'
$installDir = Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'

# Restore only ICS enabled by this installation. A legacy install has no
# ownership record: never guess which existing network settings belong to it.
$statePath = Join-Path $installDir 'network-state.json'
if (Test-Path $statePath) {
  $state = Get-Content -Raw $statePath | ConvertFrom-Json
  if ($state.version -ne 1) { throw 'Unsupported network ownership record.' }
  $adapters = @(Get-NetAdapter -Physical | Where-Object { ([string]$_.InterfaceGuid).Trim('{}').ToLowerInvariant() -eq $state.ethernetGuid })
  if ($adapters.Count -ne 1) { throw 'Recorded Ethernet adapter unavailable; network state preserved for retry.' }
  $idx = $adapters[0].ifIndex
  $share = New-Object -ComObject HNetCfg.HNetShare
  $configs = @{}
  foreach ($connection in @($share.EnumEveryConnection())) {
    $props = $share.NetConnectionProps($connection)
    $configs[$props.Guid.ToString().Trim('{}').ToLowerInvariant()] = $share.INetSharingConfigurationForINetConnection.Invoke($connection)
  }
  foreach ($item in @(
    @{ owned = $state.ownedPrivate; guid = $state.ethernetGuid; type = 1 },
    @{ owned = $state.ownedPublic; guid = $state.internetGuid; type = 0 }
  )) {
    if (-not $item.owned) { continue }
    if (-not $configs.ContainsKey($item.guid)) { throw 'Recorded ICS connection unavailable.' }
    $config = $configs[$item.guid]
    if ($config.SharingEnabled -and $config.SharingConnectionType -eq $item.type) {
      $config.DisableSharing()
      if ($config.SharingEnabled) { throw 'ICS disable verification failed.' }
    }
  }
  if ($state.ownedPrivate) {
    # ICS normally assigns this host IP. Remove only if absent before installation.
    $before = @($state.beforeAddresses | ForEach-Object { $_.IPAddress })
    if ($before -notcontains '192.168.137.1') {
      Get-NetIPAddress -InterfaceIndex $idx -IPAddress '192.168.137.1' -ErrorAction SilentlyContinue |
        Remove-NetIPAddress -Confirm:$false
    }
    foreach ($address in @($state.beforeAddresses)) {
      if (-not (Get-NetIPAddress -InterfaceIndex $idx -IPAddress $address.IPAddress -ErrorAction SilentlyContinue)) {
        New-NetIPAddress -InterfaceIndex $idx -IPAddress $address.IPAddress -PrefixLength $address.PrefixLength -SkipAsSource ([bool]$address.SkipAsSource) | Out-Null
      }
    }
    if ($state.beforeDhcp -in @('Enabled','Disabled')) {
      Set-NetIPInterface -InterfaceIndex $idx -AddressFamily IPv4 -Dhcp $state.beforeDhcp
    }
  }
} elseif (Test-Path $installDir) {
  throw 'Legacy installation has no network ownership record. Preserve files and review legacy network settings before removal.'
}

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
