$ErrorActionPreference = 'Stop'
$failureLog = Join-Path $env:TEMP 'saganexus-gateway-install-error.log'
trap {
  $_ | Out-String | Set-Content -Path $failureLog -Encoding UTF8
  throw
}

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath
  $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru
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
  $ethernet = Get-PhysicalEthernetAdapters
  try {
    $internet = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object RouteMetric, InterfaceMetric | ForEach-Object { Get-NetAdapter -InterfaceIndex $_.ifIndex -ErrorAction SilentlyContinue } | Where-Object {
      $_ -and $_.Status -eq 'Up' -and "$($_.Name) $($_.InterfaceDescription)" -notmatch 'virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge|tap|wintun|wireguard|openvpn'
    } | Select-Object -First 1)
    if ($internet.Count -ne 1 -or $ethernet.Count -ne 1 -or $internet[0].ifIndex -eq $ethernet[0].ifIndex) { throw 'Não foi possível identificar Wi-Fi com rota padrão e Ethernet conectada.' }
    Set-Service -Name SharedAccess -StartupType Manual -ErrorAction Stop
    Start-Service -Name SharedAccess -ErrorAction Stop
    (Get-Service -Name SharedAccess -ErrorAction Stop).WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
    $internetGuid = ([guid]::Parse(([string](Get-NetAdapter -InterfaceIndex $internet[0].ifIndex).InterfaceGuid))).ToString('B').Trim('{}').ToLowerInvariant()
    $ethernetGuid = ([guid]::Parse(([string]$ethernet[0].InterfaceGuid))).ToString('B').Trim('{}').ToLowerInvariant()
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
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
      $ethernetAddress = Get-NetIPAddress -InterfaceIndex $ethernet[0].ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.PrefixOrigin -ne 'WellKnown' }
      if ($ethernetAddress) { break }
      Start-Sleep -Seconds 1
    }
    if (-not $ethernetAddress) { throw 'ICS não atribuiu um IPv4 válido à Ethernet.' }
    Write-Output "ICS configurado: $($internet[0].Name) -> $($ethernet[0].Name)"
  } catch {
    if ($ethernet.Count -gt 0) { throw }
    Write-Warning "ICS não foi configurado: $($_.Exception.Message). A ponte continuará sendo instalada sem Ethernet."
  }
  foreach ($rule in @(@{ Name = 'SagaNexus Gateway Discovery Beacon'; Ports = '8786'; Protocol = 'UDP' }, @{ Name = 'SagaNexus Gateway Bridge Discovery'; Ports = '8787'; Protocol = 'TCP' }, @{ Name = 'SagaNexus Gateway Bridge Pairing'; Ports = '8800-8863'; Protocol = 'TCP' })) {
    Remove-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Action Allow -Protocol $rule.Protocol -LocalPort $rule.Ports -Profile Private,Public | Out-Null
  }
}

Configure-BridgeNetworking

$source = [IO.Path]::GetFullPath((Split-Path -Parent $PSCommandPath))
$trustCertificate = Join-Path $source 'saganexus-internal.cer'
if (Test-Path $trustCertificate -PathType Leaf) {
  try { Import-Certificate -FilePath $trustCertificate -CertStoreLocation 'Cert:\LocalMachine\TrustedPublisher' -ErrorAction Stop | Out-Null } catch { }
  try { Import-Certificate -FilePath $trustCertificate -CertStoreLocation 'Cert:\LocalMachine\Root' -ErrorAction Stop | Out-Null } catch { }
}
$installDir = Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge'
$bridgeLog = Join-Path $installDir 'bridge.log'
$installLog = Join-Path $installDir 'install.log'
$taskName = 'SagaNexus Gateway Bridge'
$ethernetAdapters = Get-PhysicalEthernetAdapters
if ($ethernetAdapters.Count -gt 1) {
  throw "É necessária no máximo uma interface Ethernet física ativa; encontradas $($ethernetAdapters.Count)."
}
$ethernetInterface = if ($ethernetAdapters.Count -eq 1) { $ethernetAdapters[0] } else { $null }
$ethernetInterfaceName = if ($ethernetInterface) { $ethernetInterface.Name.Replace("'", "''") } else { '' }
$ethernetIp = if ($ethernetInterface) { (Get-NetIPAddress -InterfaceIndex $ethernetInterface.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
  Select-Object -First 1).IPAddress } else { $null }
if ($ethernetInterface -and -not $ethernetIp) { throw "A interface Ethernet '$($ethernetInterface.Name)' está ativa, mas não possui IPv4." }
$files = @('node.exe', 'gateway_lan_bridge.ts', 'bridge_network_interfaces.ts', 'bridge_gateway_discovery.ts', 'bridge_tcp_tunnels.ts', 'bridge_pairing_relay.ts', 'gateway_dhcp.ts')
foreach ($command in @('ssh.exe', 'ssh-keyscan.exe')) { if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { throw "OpenSSH obrigatório não encontrado: $command" } }
foreach ($file in $files) { if (-not (Test-Path (Join-Path $source $file) -PathType Leaf)) { throw "Pacote incompleto: $file" } }

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$installedNode = Join-Path $installDir 'node.exe'
Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object {
  try { $_.Path -eq $installedNode } catch { $false }
} | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500
try {
  $probe = [IO.File]::Open($installLog, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $probe.Dispose()
} catch {
  $installLog = Join-Path $installDir ('bridge-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
}
Add-Content -Path $installLog -Value "`r`n[$(Get-Date -Format o)] Início da instalação. source=$source"
Add-Content -Path $installLog -Value "[$(Get-Date -Format o)] Instalação sem exigência de Ethernet; a ponte fará detecção automática da rede."

$node = Join-Path $installDir 'node.exe'
$bridge = Join-Path $installDir 'gateway_lan_bridge.ts'
Copy-Item (Join-Path $source 'node.exe') $node -Force
Copy-Item (Join-Path $source 'gateway_lan_bridge.ts') $bridge -Force
Copy-Item (Join-Path $source 'bridge_pairing_relay.ts') (Join-Path $installDir 'bridge_pairing_relay.ts') -Force
Copy-Item (Join-Path $source 'bridge_network_interfaces.ts') (Join-Path $installDir 'bridge_network_interfaces.ts') -Force
Copy-Item (Join-Path $source 'bridge_gateway_discovery.ts') (Join-Path $installDir 'bridge_gateway_discovery.ts') -Force
Copy-Item (Join-Path $source 'bridge_tcp_tunnels.ts') (Join-Path $installDir 'bridge_tcp_tunnels.ts') -Force
Copy-Item (Join-Path $source 'gateway_dhcp.ts') (Join-Path $installDir 'gateway_dhcp.ts') -Force

& $node --version 2>&1 | Add-Content -Path $installLog
if ($LASTEXITCODE -ne 0) { throw "Node não conseguiu iniciar; consulte $installLog" }
Add-Content -Path $installLog -Value "[$(Get-Date -Format o)] Node validado: $node"

$powershell = Join-Path $PSHOME 'powershell.exe'
$ignoredPattern = 'virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge|tap|wintun|wireguard|openvpn'
$ethernetLookup = if ($ethernetInterfaceName) { "(Get-NetAdapter -Name '$ethernetInterfaceName' -ErrorAction SilentlyContinue).ifIndex" } else { '$null' }
$ethernetAliasArg = if ($ethernetInterfaceName) { "'$ethernetInterfaceName'" } else { '$null' }
$command = "`$ignoredPattern = '$ignoredPattern'; `$ethernetAlias = $ethernetAliasArg; `$ethernetIfIndex = $ethernetLookup; `$wifiIp = `$null; for (`$i = 0; `$i -lt 15; `$i++) { `$wifiIfIndex = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { -not `$ethernetIfIndex -or `$_.ifIndex -ne `$ethernetIfIndex } | Sort-Object RouteMetric, InterfaceMetric | Where-Object { `$adapter = Get-NetAdapter -InterfaceIndex `$_.ifIndex -ErrorAction SilentlyContinue; `$adapter -and `$adapter.Status -eq 'Up' -and `"`$(`$adapter.Name) `$(`$adapter.InterfaceDescription)`" -notmatch `$ignoredPattern } | Select-Object -First 1).ifIndex; if (`$wifiIfIndex) { `$wifiIp = (Get-NetIPAddress -InterfaceIndex `$wifiIfIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { `$_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Select-Object -First 1).IPAddress }; if (`$wifiIp) { break }; Start-Sleep -Seconds 2 }; if (-not `$wifiIp) { throw 'Wi-Fi IPv4 não encontrado; conecte o PC ao mesmo Wi-Fi do celular.' }; if (`$ethernetAlias) { `$env:SAGANEXUS_ETHERNET_INTERFACE = `$ethernetAlias; `$ethernetIp = (Get-NetIPAddress -InterfaceAlias `$ethernetAlias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { `$_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Select-Object -First 1).IPAddress; if (`$ethernetIp) { `$parts = `$ethernetIp.Split('.'); `$leaseIp = (`$parts[0..2] -join '.') + '.2'; `$env:SAGANEXUS_DHCP='1'; `$env:SAGANEXUS_DHCP_SERVER=`$ethernetIp; `$env:SAGANEXUS_DHCP_IP=`$leaseIp; `$env:SAGANEXUS_DHCP_BIND=`$ethernetIp } }; & '$node' '$bridge' `$wifiIp *>> '$bridgeLog'"
$action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command `"$command`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Add-Content -Path $installLog -Value "[$(Get-Date -Format o)] Tarefa registrada. node=$node bridge=$bridge"
Start-ScheduledTask -TaskName $taskName
for ($attempt = 0; $attempt -lt 30; $attempt++) {
  Start-Sleep -Seconds 1
  if (Select-String -Path $bridgeLog -Pattern 'Discovery: [1-9][0-9]* gateway\(s\)' -Quiet -ErrorAction SilentlyContinue) { break }
}
$task = Get-ScheduledTask -TaskName $taskName
$info = Get-ScheduledTaskInfo -TaskName $taskName
Add-Content -Path $installLog -Value "[$(Get-Date -Format o)] Tarefa: state=$($task.State) lastResult=$($info.LastTaskResult) lastRun=$($info.LastRunTime)"
if ($info.LastTaskResult -ne 0 -and $task.State -ne 'Running') { throw "A tarefa falhou (LastTaskResult=$($info.LastTaskResult)); consulte $installLog" }
if (-not (Select-String -Path $bridgeLog -Pattern 'Discovery: [1-9][0-9]* gateway\(s\)' -Quiet -ErrorAction SilentlyContinue)) {
  $neighborAlias = if ($ethernetInterface) { $ethernetInterface.Name } else { 'Ethernet' }
  $neighbors = (Get-NetNeighbor -InterfaceAlias $neighborAlias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Out-String).Trim()
  Add-Content -Path $installLog -Value "[$(Get-Date -Format o)] Gateway não encontrado após 30s. Ethernet neighbors:`r`n$neighbors"
  Write-Warning "Ponte instalada, mas nenhum gateway foi encontrado após 30s; consulte $installLog"
}
Write-Output "Ponte instalada. Log: $bridgeLog"
