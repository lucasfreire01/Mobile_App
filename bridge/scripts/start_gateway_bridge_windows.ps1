$ErrorActionPreference = 'Stop'
$installDir = Split-Path -Parent $PSCommandPath
$node = Join-Path $installDir 'node.exe'
$bridge = Join-Path $installDir 'gateway_lan_bridge.ts'
$ethernet = @(Get-NetAdapter -Physical | Where-Object {
  $_.Status -eq 'Up' -and ($_.MediaType -match '802\.3|Ethernet' -or $_.Name -match 'Ethernet|LAN|Local Area Connection')
}) | Select-Object -First 1

if (-not $ethernet) { throw 'Nenhuma interface Ethernet ativa foi encontrada.' }
$address = Get-NetIPAddress -InterfaceIndex $ethernet.ifIndex -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
  Select-Object -First 1
if (-not $address) { throw "A interface Ethernet '$($ethernet.Name)' não possui IPv4." }

$parts = $address.IPAddress.Split('.')
$leaseIp = ($parts[0..2] -join '.') + '.2'
$env:SAGANEXUS_ETHERNET_INTERFACE = $ethernet.Name
$env:SAGANEXUS_DHCP = '1'
$env:SAGANEXUS_DHCP_SERVER = $address.IPAddress
$env:SAGANEXUS_DHCP_IP = $leaseIp
$env:SAGANEXUS_DHCP_BIND = $address.IPAddress
$ignoredPattern = 'virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge|tap|wintun|wireguard|openvpn'
$wifiIfIndex = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
  Where-Object { $_.ifIndex -ne $ethernet.ifIndex } |
  Sort-Object RouteMetric, InterfaceMetric |
  Where-Object {
    $adapter = Get-NetAdapter -InterfaceIndex $_.ifIndex -ErrorAction SilentlyContinue
    $adapter -and $adapter.Status -eq 'Up' -and "$($adapter.Name) $($adapter.InterfaceDescription)" -notmatch $ignoredPattern
  } |
  Select-Object -First 1).ifIndex
$wifiAddress = if ($wifiIfIndex) {
  Get-NetIPAddress -InterfaceIndex $wifiIfIndex -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
    Select-Object -First 1
}
if (-not $wifiAddress) { throw 'Não foi possível obter o IPv4 da interface com rota padrão.' }
& $node $bridge $wifiAddress.IPAddress
