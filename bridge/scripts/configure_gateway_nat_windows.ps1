param([int]$InterfaceIndex)

$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Este módulo deve ser executado pelo instalador elevado.'
}

$natName = 'SagaNexusGatewayNat'
$prefix = '192.168.250.0/24'
$hostAddress = '192.168.250.1'

$existing = Get-NetNat -Name $natName -ErrorAction SilentlyContinue
if (-not $existing) { New-NetNat -Name $natName -InternalIPInterfaceAddressPrefix $prefix | Out-Null }

$address = Get-NetIPAddress -InterfaceIndex $InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object IPAddress -eq $hostAddress
if (-not $address) {
  New-NetIPAddress -InterfaceIndex $InterfaceIndex -IPAddress $hostAddress -PrefixLength 24 -AddressFamily IPv4 | Out-Null
}

foreach ($rule in @(
  @{ Name = 'SagaNexus Gateway Bridge Discovery'; Ports = '8787' },
  @{ Name = 'SagaNexus Gateway Bridge Pairing'; Ports = '8800-8863' }
)) {
  Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Action Allow -Protocol TCP -LocalPort $rule.Ports -Profile Private -EdgeTraversalPolicy Allow | Out-Null
}

Write-Output "WinNAT configurado: $prefix via Ethernet $hostAddress"
