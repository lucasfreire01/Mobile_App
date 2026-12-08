param(
    [string]$OutputPath = (Join-Path $env:TEMP 'saganexus-gateway-bridge-windows-x64.exe'),
    [string]$CertificateThumbprint,
    [string]$CertificatePath = (Join-Path $env:TEMP 'saganexus-internal.cer')
)
$ErrorActionPreference = 'Stop'
$version = '24.22.2'
$output = $OutputPath
$output = [System.IO.Path]::GetFullPath($output)
if ([System.IO.Path]::GetExtension($output).ToLowerInvariant() -ne '.exe') { throw 'O pacote Windows deve ser um executável .exe.' }
$files = @('gateway_lan_bridge.ts', 'bridge_network_interfaces.ts', 'bridge_gateway_discovery.ts', 'bridge_tcp_tunnels.ts', 'bridge_pairing_relay.ts', 'gateway_dhcp.ts', 'bridge_log_windows.ps1', 'install_gateway_bridge_windows.ps1', 'uninstall_gateway_bridge_windows.ps1')
foreach ($file in $files) {
    if (-not (Test-Path (Join-Path $PSScriptRoot $file) -PathType Leaf)) { throw 'Fontes da ponte incompletas.' }
}
$work = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
$pending = $null
$pendingDirectory = $null
$archive = "node-v$version-win-x64.zip"
$base = "https://nodejs.org/dist/v$version"
New-Item -ItemType Directory -Path $work | Out-Null
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$workAcl = Get-Acl $work
$workAcl.SetAccessRuleProtection($true, $false)
$workAcl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
Set-Acl -Path $work -AclObject $workAcl
try {
    $sums = Join-Path $work 'SHASUMS256.txt'
    $zip = Join-Path $work $archive
    if ($env:SAGANEXUS_NODE_ZIP -and (Test-Path $env:SAGANEXUS_NODE_ZIP -PathType Leaf)) {
        Copy-Item $env:SAGANEXUS_NODE_ZIP $zip -Force
        $sums = $null
    } else {
        Invoke-WebRequest "$base/SHASUMS256.txt" -OutFile $sums
        Invoke-WebRequest "$base/$archive" -OutFile $zip
    }
    $line = if ($sums) { Get-Content $sums | Where-Object { $_ -match "  $([regex]::Escape($archive))$" } | Select-Object -First 1 } elseif ($env:SAGANEXUS_NODE_ZIP_SHA256) { "$env:SAGANEXUS_NODE_ZIP_SHA256  $archive" }
    if (-not $line) { throw "Manifesto oficial não contém $archive" }
    $expected = if ($line) { ($line -split '\s+')[0].ToLowerInvariant() } elseif ($env:SAGANEXUS_NODE_ZIP_SHA256) { $env:SAGANEXUS_NODE_ZIP_SHA256.ToLowerInvariant() } else { throw 'SHA-256 do Node não informado.' }
    $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { throw 'SHA-256 do Node não confere com o manifesto oficial.' }

    Expand-Archive $zip (Join-Path $work 'node')
    $package = Join-Path $work 'package'
    New-Item -ItemType Directory -Path $package | Out-Null
    Copy-Item (Join-Path $work "node/node-v$version-win-x64/node.exe") $package
    Copy-Item (Join-Path $PSScriptRoot 'gateway_lan_bridge.ts') $package
    Copy-Item (Join-Path $PSScriptRoot 'bridge_pairing_relay.ts') $package
    Copy-Item (Join-Path $PSScriptRoot 'bridge_network_interfaces.ts') $package
    Copy-Item (Join-Path $PSScriptRoot 'bridge_gateway_discovery.ts') $package
    Copy-Item (Join-Path $PSScriptRoot 'bridge_tcp_tunnels.ts') $package
    Copy-Item (Join-Path $PSScriptRoot 'gateway_dhcp.ts') $package
    Copy-Item (Join-Path $PSScriptRoot 'bridge_log_windows.ps1') $package
    Copy-Item (Join-Path $PSScriptRoot 'uninstall_gateway_bridge_windows.ps1') $package
    Copy-Item (Join-Path $PSScriptRoot 'install_gateway_bridge_windows.ps1') (Join-Path $package 'install.ps1')
    if (Test-Path $CertificatePath -PathType Leaf) {
        Copy-Item $CertificatePath (Join-Path $package 'saganexus-internal.cer') -Force
    }
    $installCommand = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0install.ps1`"`r`nexit /b %ERRORLEVEL%`r`n"
    Set-Content -Path (Join-Path $package 'install.cmd') -Encoding ASCII -Value $installCommand
$launcher = Join-Path $PSScriptRoot '..\BridgeSelfExtractor\BridgeSelfExtractor\publish\BridgeSelfExtractor.exe'
    if (-not (Test-Path $launcher -PathType Leaf)) { throw 'Empacotador alternativo não compilado.' }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $output) | Out-Null
    $payload = Join-Path $work 'payload.zip'
    Compress-Archive -Path (Join-Path $package '*') -DestinationPath $payload -Force
    $marker = [Text.Encoding]::ASCII.GetBytes("SAGANEXUS_BRIDGE_PAYLOAD_V1`n")
    $launcherBytes = [IO.File]::ReadAllBytes($launcher)
    $payloadBytes = [IO.File]::ReadAllBytes($payload)
    $stream = [IO.File]::Open($output, [IO.FileMode]::Create)
    try { $stream.Write($launcherBytes,0,$launcherBytes.Length); $stream.Write($marker,0,$marker.Length); $stream.Write($payloadBytes,0,$payloadBytes.Length) } finally { $stream.Dispose() }
    if ($CertificateThumbprint) {
        $signTool = Get-Command signtool.exe -ErrorAction SilentlyContinue
        if (-not $signTool) {
            $sdkSignTool = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.19041.0\x64\signtool.exe'
            if (-not (Test-Path $sdkSignTool -PathType Leaf)) { throw 'signtool.exe não encontrado.' }
            $signTool = Get-Item $sdkSignTool
        }
        $certificate = Get-ChildItem "Cert:\CurrentUser\My\$CertificateThumbprint" -ErrorAction Stop
        if (-not $certificate.HasPrivateKey) { throw 'O certificado informado não possui chave privada.' }
        $signToolPath = if ($signTool -is [System.IO.FileInfo]) { $signTool.FullName } else { $signTool.Source }
        & $signToolPath sign /sha1 $certificate.Thumbprint /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $output
        if ($LASTEXITCODE -ne 0) { throw "signtool falhou com código $LASTEXITCODE." }
        $signature = Get-AuthenticodeSignature $output
        if (-not $signature.SignerCertificate -or $signature.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
            throw "Assinatura inválida ou certificado inesperado: $($signature.Status)"
        }
    }
    Write-Output "Pacote criado: $output"
}
finally {
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    if ($pending) { Remove-Item $pending -Force -ErrorAction SilentlyContinue }
    if ($pendingDirectory) { Remove-Item $pendingDirectory -Recurse -Force -ErrorAction SilentlyContinue }
}
