$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('saganexus-log-test-' + [guid]::NewGuid())
try {
  $env:LOCALAPPDATA = $root
  . (Join-Path $PSScriptRoot '../bridge_log_windows.ps1')
  Write-BridgeLog 'INSTALLER' 'OK' 'fixture installed'
  Write-BridgeLog 'BACKEND' 'ERROR' ('HTTP 503 token=' + ('A' * 43) + ' password=fixture-secret')
  try { throw 'EADDRINUSE port 8787' } catch { Write-BridgeError 'BRIDGE' $_ }
  $log = Get-Content $script:BridgeLogPath -Raw
  foreach ($expected in @('[V21] [INSTALLER] [OK]', '[BACKEND] [ERROR] HTTP 503', 'EADDRINUSE port 8787', 'stack=', '[redacted]')) {
    if (-not $log.Contains($expected)) { throw "Missing $expected" }
  }
  if ($log.Contains(('A' * 43)) -or $log.Contains('fixture-secret')) { throw 'Credential leaked' }
  [IO.File]::WriteAllText($script:BridgeLogPath, ('x' * 5MB))
  Write-BridgeLog 'DISCOVERY' 'OK' 'rotation fixture'
  if (-not (Test-Path "$script:BridgeLogPath.1")) { throw 'Rotation missing' }
  if (-not (Get-Content $script:BridgeLogPath -Raw).Contains('rotation fixture')) { throw 'New log missing' }
  Write-Output 'PASS unified log, real errors, redaction, rotation'
} finally { Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue }
