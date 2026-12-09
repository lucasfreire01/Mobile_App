$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'bridge_log_windows.ps1')
$stage = 'INSTALLER'
trap {
  Write-BridgeError $stage $_
  Write-BridgeLog 'INSTALLER' 'FATAL' ("Installation failed at " + $stage)
  throw
}
Write-BridgeLog 'INSTALLER' 'INFO' 'Installation started'
if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath
  $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru
  Write-BridgeLog "INSTALLER" $(if ($process.ExitCode -eq 0) {"OK"} else {"ERROR"}) ("Elevated installer exit=" + $process.ExitCode)
  exit $process.ExitCode
}

function Get-PhysicalEthernetAdapters {
  @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object {
    $_.Status -eq 'Up' -and
    $_.Name -notmatch 'virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge|tap|wintun|wireguard|openvpn' -and
    ($_.MediaType -match '802\.3|Ethernet' -or $_.Name -match 'Ethernet|LAN|Local Area Connection')
  })
}

function Configure-BridgeNetworking {
  $ethernet = @(Get-PhysicalEthernetAdapters)
  try {
    $internet = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object RouteMetric, InterfaceMetric | ForEach-Object { Get-NetAdapter -InterfaceIndex $_.ifIndex -ErrorAction SilentlyContinue } | Where-Object {
      $_ -and $_.Status -eq 'Up' -and "$($_.Name) $($_.InterfaceDescription)" -notmatch 'virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge|tap|wintun|wireguard|openvpn'
    } | Select-Object -First 1)
    if ($internet.Count -ne 1 -or $ethernet.Count -ne 1 -or $internet[0].ifIndex -eq $ethernet[0].ifIndex) { throw 'Não foi possível identificar Wi-Fi com rota padrão e Ethernet conectada.' }
    Set-Service -Name SharedAccess -StartupType Automatic -ErrorAction Stop
    Start-Service -Name SharedAccess -ErrorAction Stop
    (Get-Service -Name SharedAccess -ErrorAction Stop).WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
    $internetGuid = ([guid]::Parse(([string](Get-NetAdapter -InterfaceIndex $internet[0].ifIndex).InterfaceGuid))).ToString('B').Trim('{}').ToLowerInvariant()
    $ethernetGuid = ([guid]::Parse(([string]$ethernet[0].InterfaceGuid))).ToString('B').Trim('{}').ToLowerInvariant()
    $networkStateDir = Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'
    $networkStatePath = Join-Path $networkStateDir 'network-state.json'
    $share = New-Object -ComObject HNetCfg.HNetShare
    $sharing = @()
    foreach ($connection in @($share.EnumEveryConnection())) {
      $props = $share.NetConnectionProps($connection)
      $config = $share.INetSharingConfigurationForINetConnection.Invoke($connection)
      if ($config.SharingEnabled) {
        $sharing += [pscustomobject]@{ guid = $props.Guid.ToString().Trim('{}').ToLowerInvariant(); type = [int]$config.SharingConnectionType }
      }
    }
    foreach ($entry in $sharing) {
      if (($entry.type -eq 0 -and $entry.guid -ne $internetGuid) -or ($entry.type -eq 1 -and $entry.guid -ne $ethernetGuid)) {
        throw 'Existing ICS belongs to other interfaces; refusing to change it.'
      }
    }
    if (-not (Test-Path $networkStatePath)) {
      $beforeAddresses = @(Get-NetIPAddress -InterfaceIndex $ethernet[0].ifIndex -AddressFamily IPv4 | Where-Object { $_.PrefixOrigin -eq 'Manual' } | Select-Object IPAddress,PrefixLength,SkipAsSource)
      $beforeDhcp = [string](Get-NetIPInterface -InterfaceIndex $ethernet[0].ifIndex -AddressFamily IPv4).Dhcp
      New-Item -ItemType Directory -Force -Path $networkStateDir | Out-Null
      [pscustomobject]@{
        version = 1
        internetGuid = $internetGuid
        ethernetGuid = $ethernetGuid
        ownedPublic = -not (@($sharing | Where-Object { $_.guid -eq $internetGuid -and $_.type -eq 0 }).Count)
        ownedPrivate = -not (@($sharing | Where-Object { $_.guid -eq $ethernetGuid -and $_.type -eq 1 }).Count)
        beforeAddresses = $beforeAddresses
        beforeDhcp = $beforeDhcp
      } | ConvertTo-Json -Depth 5 | Set-Content -Path $networkStatePath -Encoding UTF8
    } else {
      $previous = Get-Content -Raw $networkStatePath | ConvertFrom-Json
      if ($previous.version -ne 1 -or $previous.internetGuid -ne $internetGuid -or $previous.ethernetGuid -ne $ethernetGuid) {
        throw 'Existing network ownership belongs to different interfaces; uninstall first.'
      }
    }
    $icsScript = Join-Path $env:TEMP ('saganexus-ics-' + [guid]::NewGuid().ToString('N') + '.ps1')
    @"
`$ErrorActionPreference = 'Stop'
`$share = New-Object -ComObject HNetCfg.HNetShare
`$props = @{}
foreach (`$connection in @(`$share.EnumEveryConnection())) { `$p = `$share.NetConnectionProps(`$connection); `$props[`$p.Guid.ToString().Trim('{}').ToLowerInvariant()] = `$connection }
if (-not `$props.ContainsKey('$internetGuid') -or -not `$props.ContainsKey('$ethernetGuid')) { throw 'Interfaces não disponíveis para ICS.' }
`$public = `$share.INetSharingConfigurationForINetConnection.Invoke(`$props['$internetGuid'])
`$private = `$share.INetSharingConfigurationForINetConnection.Invoke(`$props['$ethernetGuid'])
if (-not `$public.SharingEnabled -or `$public.SharingConnectionType -ne 0) { `$public.EnableSharing(0) }
if (-not `$private.SharingEnabled -or `$private.SharingConnectionType -ne 1) { `$private.EnableSharing(1) }
`$public = `$share.INetSharingConfigurationForINetConnection.Invoke(`$props['$internetGuid'])
`$private = `$share.INetSharingConfigurationForINetConnection.Invoke(`$props['$ethernetGuid'])
if (-not `$public.SharingEnabled -or `$public.SharingConnectionType -ne 0 -or -not `$private.SharingEnabled -or `$private.SharingConnectionType -ne 1) { throw 'ICS não confirmou o compartilhamento nas duas interfaces.' }
"@ | Set-Content -Path $icsScript -Encoding UTF8
    try {
      & $icsScript
    } finally { Remove-Item $icsScript -Force -ErrorAction SilentlyContinue }
    function Wait-IcsEthernet {
      for ($attempt = 0; $attempt -lt 20; $attempt++) {
        $addresses = @(Get-NetIPAddress -InterfaceIndex $ethernet[0].ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
          Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.AddressState -eq 'Preferred' })
        $listeners = @(Get-NetUDPEndpoint -LocalPort 67 -ErrorAction SilentlyContinue)
        foreach ($address in $addresses) {
          if ($listeners.LocalAddress -contains $address.IPAddress) { return $address }
        }
        Start-Sleep -Seconds 1
      }
    }
    $ethernetAddress = Wait-IcsEthernet
    if (-not $ethernetAddress) {
      $ownership = Get-Content -Raw $networkStatePath | ConvertFrom-Json
      if (-not $ownership.ownedPublic -or -not $ownership.ownedPrivate) { throw 'ICS recovery refused: sharing is not owned by SagaNexus.' }
      # Recover only the inactive Wi-Fi Direct adapter holding the ICS default address.
      $conflicts = @(Get-NetIPAddress -IPAddress '192.168.137.1' -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceIndex -ne $ethernet[0].ifIndex })
      if ($conflicts.Count -ne 1) { throw 'ICS Ethernet IPv4/DHCP unavailable; no unique stale hotspot address.' }
      $conflict = $conflicts[0]
      $virtual = Get-NetAdapter -IncludeHidden -InterfaceIndex $conflict.InterfaceIndex -ErrorAction Stop
      if ($virtual.Status -ne 'Disconnected' -or $virtual.InterfaceDescription -notmatch 'Wi-Fi Direct Virtual Adapter' -or $conflict.AddressState -ne 'Tentative') { throw 'ICS recovery refused: conflicting address is not an inactive hotspot.' }
      function Get-OwnedIcsConfigurations {
        $current = New-Object -ComObject HNetCfg.HNetShare
        $configs = @{}
        foreach ($connection in @($current.EnumEveryConnection())) {
          $props = $current.NetConnectionProps($connection)
          $id = $props.Guid.ToString().Trim('{}').ToLowerInvariant()
          $cfg = $current.INetSharingConfigurationForINetConnection.Invoke($connection)
          if ($cfg.SharingEnabled -and (($cfg.SharingConnectionType -eq 0 -and $id -ne $internetGuid) -or ($cfg.SharingConnectionType -eq 1 -and $id -ne $ethernetGuid))) { throw 'Unrelated ICS sharing detected.' }
          $configs[$id] = $cfg
        }
        if (-not $configs.ContainsKey($internetGuid) -or -not $configs.ContainsKey($ethernetGuid)) { throw 'ICS adapters missing.' }
        return $configs
      }
      $configs = Get-OwnedIcsConfigurations
      Write-BridgeLog 'NETWORK' 'WARN' 'Recovering stale inactive Wi-Fi Direct ICS address'
      $hotspot = Get-Service icssvc -ErrorAction SilentlyContinue
      if ($hotspot -and $hotspot.Status -eq 'Running') { Stop-Service icssvc -ErrorAction Stop }
      $configs = Get-OwnedIcsConfigurations
      if ($configs[$ethernetGuid].SharingEnabled) { $configs[$ethernetGuid].DisableSharing() }
      if ($configs[$internetGuid].SharingEnabled) { $configs[$internetGuid].DisableSharing() }
      Get-NetIPAddress -InterfaceIndex $virtual.ifIndex -IPAddress '192.168.137.1' -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction Stop
      Start-Sleep -Seconds 2
      $configs = Get-OwnedIcsConfigurations
      $configs[$internetGuid].EnableSharing(0)
      $configs[$ethernetGuid].EnableSharing(1)
      $configs = Get-OwnedIcsConfigurations
      if (-not $configs[$internetGuid].SharingEnabled -or $configs[$internetGuid].SharingConnectionType -ne 0 -or -not $configs[$ethernetGuid].SharingEnabled -or $configs[$ethernetGuid].SharingConnectionType -ne 1) { throw 'ICS recovery sharing verification failed.' }
      $ethernetAddress = Wait-IcsEthernet
    }
    if (-not $ethernetAddress) { throw 'ICS não atribuiu IPv4 e DHCP válidos à Ethernet.' }
    Write-BridgeLog "NETWORK" "OK" "ICS confirmed"
    Write-Output "ICS configurado: $($internet[0].Name) -> $($ethernet[0].Name)"
  } catch {
    Write-BridgeError "NETWORK" $_
    if ($ethernet.Count -gt 0) { throw }
    Write-Warning "ICS não foi configurado: $($_.Exception.Message). A ponte continuará sendo instalada sem Ethernet."
  }
  $script:stage = "FIREWALL"
  foreach ($rule in @(@{ Name = 'SagaNexus Gateway Discovery Beacon'; Ports = '8786'; Protocol = 'UDP' }, @{ Name = 'SagaNexus Gateway Bridge Discovery'; Ports = '8787'; Protocol = 'TCP' }, @{ Name = 'SagaNexus Gateway Bridge Pairing'; Ports = '8800-8863'; Protocol = 'TCP' })) {
    Remove-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Action Allow -Protocol $rule.Protocol -LocalPort $rule.Ports -Profile Private,Public | Out-Null
  }
  Write-BridgeLog "FIREWALL" "OK" "Firewall rules configured"
}

$stage = "NETWORK"
Configure-BridgeNetworking
$stage = "DEPENDENCIES"

$source = [IO.Path]::GetFullPath((Split-Path -Parent $PSCommandPath))
$trustCertificate = Join-Path $source 'saganexus-internal.cer'
if (Test-Path $trustCertificate -PathType Leaf) {
  try { Import-Certificate -FilePath $trustCertificate -CertStoreLocation 'Cert:\LocalMachine\TrustedPublisher' -ErrorAction Stop | Out-Null } catch { Write-BridgeError "CERTIFICATE" $_ }
  try { Import-Certificate -FilePath $trustCertificate -CertStoreLocation 'Cert:\LocalMachine\Root' -ErrorAction Stop | Out-Null } catch { Write-BridgeError "CERTIFICATE" $_ }
}
$installDir = Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'
$bridgeLog = $script:BridgeLogPath
$runStarted = $null
$taskName = 'SagaNexus Gateway Bridge'
$ethernetAdapters = @(Get-PhysicalEthernetAdapters)
if ($ethernetAdapters.Count -gt 1) {
  throw "É necessária no máximo uma interface Ethernet física ativa; encontradas $($ethernetAdapters.Count)."
}
$ethernetInterface = if ($ethernetAdapters.Count -eq 1) { $ethernetAdapters[0] } else { $null }
$ethernetInterfaceName = if ($ethernetInterface) { $ethernetInterface.Name.Replace("'", "''") } else { '' }
$ethernetIp = if ($ethernetInterface) { (Get-NetIPAddress -InterfaceIndex $ethernetInterface.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
  Select-Object -First 1).IPAddress } else { $null }
if ($ethernetInterface -and -not $ethernetIp) { throw "A interface Ethernet '$($ethernetInterface.Name)' está ativa, mas não possui IPv4." }
$files = @('uninstall_gateway_bridge_windows.ps1', 'node.exe', 'bridge_log_windows.ps1', 'gateway_lan_bridge.ts', 'bridge_network_interfaces.ts', 'bridge_gateway_discovery.ts', 'bridge_tcp_tunnels.ts', 'bridge_pairing_relay.ts', 'gateway_dhcp.ts')
foreach ($command in @('ssh.exe', 'ssh-keyscan.exe')) { if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { throw "OpenSSH obrigatório não encontrado: $command" } }
foreach ($file in $files) { if (-not (Test-Path (Join-Path $source $file) -PathType Leaf)) { throw "Pacote incompleto: $file" } }

Write-BridgeLog "DEPENDENCIES" "OK" "Package and OpenSSH verified"
$stage = "FILES"
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$installedNode = Join-Path $installDir 'node.exe'
Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object {
  try { $_.Path -eq $installedNode } catch { $false }
} | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500
$node = Join-Path $installDir 'node.exe'
$bridge = Join-Path $installDir 'gateway_lan_bridge.ts'
Copy-Item (Join-Path $source 'bridge_log_windows.ps1') $installDir -Force
Copy-Item (Join-Path $source 'uninstall_gateway_bridge_windows.ps1') $installDir -Force
Copy-Item (Join-Path $source 'node.exe') $node -Force
Copy-Item (Join-Path $source 'gateway_lan_bridge.ts') $bridge -Force
Copy-Item (Join-Path $source 'bridge_pairing_relay.ts') (Join-Path $installDir 'bridge_pairing_relay.ts') -Force
Copy-Item (Join-Path $source 'bridge_network_interfaces.ts') (Join-Path $installDir 'bridge_network_interfaces.ts') -Force
Copy-Item (Join-Path $source 'bridge_gateway_discovery.ts') (Join-Path $installDir 'bridge_gateway_discovery.ts') -Force
Copy-Item (Join-Path $source 'bridge_tcp_tunnels.ts') (Join-Path $installDir 'bridge_tcp_tunnels.ts') -Force
Copy-Item (Join-Path $source 'gateway_dhcp.ts') (Join-Path $installDir 'gateway_dhcp.ts') -Force

Write-BridgeLog 'FILES' 'OK' 'Bridge files copied'
$stage = 'DEPENDENCIES'
$nodeVersion = & $node --version 2>&1
$nodeExit = $LASTEXITCODE
if ($nodeExit -ne 0) { throw "Node exit=$nodeExit; $nodeVersion" }
Write-BridgeLog 'DEPENDENCIES' 'OK' "Node validated: $nodeVersion"
$stage = 'TASK'
$powershell = Join-Path $PSHOME 'powershell.exe'
$ignoredPattern = 'virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge|tap|wintun|wireguard|openvpn'
$ethernetLookup = if ($ethernetInterfaceName) { "(Get-NetAdapter -Name '$ethernetInterfaceName' -ErrorAction SilentlyContinue).ifIndex" } else { '$null' }
$ethernetAliasArg = if ($ethernetInterfaceName) { "'$ethernetInterfaceName'" } else { '$null' }
$command = "`$ignoredPattern = '$ignoredPattern'; `$ethernetAlias = $ethernetAliasArg; `$ethernetIfIndex = $ethernetLookup; `$wifiIp = `$null; while (-not `$wifiIp) { `$wifiIfIndex = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { -not `$ethernetIfIndex -or `$_.ifIndex -ne `$ethernetIfIndex } | Sort-Object RouteMetric, InterfaceMetric | Where-Object { `$adapter = Get-NetAdapter -InterfaceIndex `$_.ifIndex -ErrorAction SilentlyContinue; `$adapter -and `$adapter.Status -eq 'Up' -and `"`$(`$adapter.Name) `$(`$adapter.InterfaceDescription)`" -notmatch `$ignoredPattern } | Select-Object -First 1).ifIndex; if (`$wifiIfIndex) { `$wifiIp = (Get-NetIPAddress -InterfaceIndex `$wifiIfIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { `$_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Select-Object -First 1).IPAddress }; if (`$wifiIp) { break }; Write-BridgeLog 'NETWORK' 'INFO' 'Waiting for Wi-Fi IPv4'; Start-Sleep -Seconds 15 }; Write-BridgeLog 'NETWORK' 'OK' ('Wi-Fi IPv4=' + `$wifiIp); if (`$ethernetAlias) { `$env:SAGANEXUS_ETHERNET_INTERFACE = `$ethernetAlias }; `$env:SAGANEXUS_DHCP='0'; Remove-Item Env:SAGANEXUS_DHCP_IP -ErrorAction SilentlyContinue; Write-BridgeLog 'DHCP' 'INFO' 'Windows ICS owns DHCP'; `$ErrorActionPreference = 'Continue'; & (Join-Path `$PSScriptRoot 'node.exe') (Join-Path `$PSScriptRoot 'gateway_lan_bridge.ts') `$wifiIp 2>&1 | ForEach-Object { `$msg = [string]`$_; `$component = if (`$msg -match '^DHCP') {'DHCP'} elseif (`$msg -match '^Discovery:|^Gateway beacon') {'DISCOVERY'} elseif (`$msg -match '^Backend') {'BACKEND'} elseif (`$msg -match '^Pareamento') {'PAIRING'} elseif (`$msg -match '^SSH') {'SSH'} else {'BRIDGE'}; `$level = if (`$_ -is [System.Management.Automation.ErrorRecord] -or `$msg -match 'error|falhou|indispon.vel|unavailable|failed|exception') {'ERROR'} elseif (`$msg -match '^Discovery: 0|Waiting|^Pareamento: failed') {'WARN'} elseif (`$msg -match '^Bridge listening|^DHCP listening|^Discovery: [1-9]|^Pareamento: submitted|^Backend activation OK') {'OK'} else {'INFO'}; Write-BridgeLog `$component `$level `$msg }; `$code = `$LASTEXITCODE; Write-BridgeLog 'BRIDGE' `$(if (`$code -eq 0) {'INFO'} else {'ERROR'}) ('Node exit=' + `$code); exit `$code"
$runner = Join-Path $installDir 'run-bridge.ps1'
@'
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'bridge_log_windows.ps1')
trap { Write-BridgeError 'BRIDGE' $_; exit 1 }
Write-BridgeLog 'BRIDGE' 'INFO' 'Scheduled bridge starting'
'@ + [Environment]::NewLine + $command | Set-Content -Path $runner -Encoding UTF8

$action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runner`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-BridgeLog "TASK" "OK" "Scheduled task registered"
$runStarted = (Get-Date).ToUniversalTime().ToString("o")
Start-ScheduledTask -TaskName $taskName
for ($attempt = 0; $attempt -lt 30; $attempt++) {
  Start-Sleep -Seconds 1
  if ((Get-Content $bridgeLog -Tail 200 -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\[([^\]]+)\].*Discovery: [1-9][0-9]* gateway\(s\)' -and $Matches[1] -ge $runStarted } | Select-Object -First 1)) { break }
}
$task = Get-ScheduledTask -TaskName $taskName
$info = Get-ScheduledTaskInfo -TaskName $taskName
Write-BridgeLog "TASK" "INFO" "state=$($task.State) lastResult=$($info.LastTaskResult) lastRun=$($info.LastRunTime)"
if ($task.State -ne 'Running') { throw "A tarefa falhou (LastTaskResult=$($info.LastTaskResult)); consulte $bridgeLog" }
if (-not ((Get-Content $bridgeLog -Tail 200 -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\[([^\]]+)\].*Discovery: [1-9][0-9]* gateway\(s\)' -and $Matches[1] -ge $runStarted } | Select-Object -First 1))) {
  $neighborAlias = if ($ethernetInterface) { $ethernetInterface.Name } else { 'Ethernet' }
  $neighbors = (Get-NetNeighbor -InterfaceAlias $neighborAlias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Out-String).Trim()
  Write-BridgeLog "DISCOVERY" "WARN" "Gateway not found after 30s. Ethernet neighbors: $neighbors"
  Write-Warning "Ponte instalada, mas nenhum gateway foi encontrado após 30s; consulte $bridgeLog"
}
Write-BridgeLog "INSTALLER" "OK" "Installation completed; task state=$($task.State)"
Write-Output "Ponte instalada. Log: $bridgeLog"
