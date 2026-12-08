# Shared, bounded diagnostic log. Never write configuration, request bodies or credentials.
$script:BridgeLogPath = Join-Path $env:LOCALAPPDATA 'SagaNexus\GatewayBridge\logs\saganexus.log'
function Protect-BridgeLogText([string]$Text) {
  $Text = [regex]::Replace($Text, '(?is)-----BEGIN [^-]*PRIVATE KEY-----.*?-----END [^-]*PRIVATE KEY-----', '[redacted private key]')
  $Text = [regex]::Replace($Text, '(?i)\bBearer\s+\S+', 'Bearer [redacted]')
  $Text = [regex]::Replace($Text, '(?i)(password|passwd|secret|token|authorization|enrollmentCode|pairingCode|privateKey|apiKey|credential)\s*["'']?\s*[:=]\s*(?:"[^"]*"|''[^'']*''|[^\s,;}&]+)', '$1=[redacted]')
  $Text = [regex]::Replace($Text, '(?i)(https?://)[^/\s@]+@', '$1[redacted]@')
  $Text = [regex]::Replace($Text, '[A-Za-z0-9_-]{43,}', '[redacted]')
  $Text = [regex]::Replace($Text, '[\x00-\x1f\x7f]', ' ')
  if ($Text.Length -gt 4096) { $Text = $Text.Substring(0,4096) + ' [truncated]' }
  return $Text
}
function Write-BridgeLog([string]$Component, [string]$Level, [string]$Message) {
  $mutex = New-Object System.Threading.Mutex($false, 'Local\SagaNexusGatewayBridgeLogV21')
  $locked = $false
  try {
    try { $locked = $mutex.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Timeout acquiring diagnostic log lock' }
    [IO.Directory]::CreateDirectory((Split-Path -Parent $script:BridgeLogPath)) | Out-Null
    if ((Test-Path $script:BridgeLogPath) -and (Get-Item $script:BridgeLogPath).Length -ge 5MB) {
      Move-Item $script:BridgeLogPath "$script:BridgeLogPath.1" -Force
    }
    $line = '[{0}] [V21] [{1}] [{2}] {3}' -f (Get-Date).ToUniversalTime().ToString('o'), $Component, $Level, (Protect-BridgeLogText $Message)
    [IO.File]::AppendAllText($script:BridgeLogPath, $line + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
  } catch {
    [Console]::Error.WriteLine('Diagnostic log unavailable: ' + (Protect-BridgeLogText $_.Exception.Message))
  } finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}
function Write-BridgeError([string]$Component, $Record) {
  Write-BridgeLog $Component 'ERROR' ("{0}; id={1}; HRESULT={2}; stack={3}" -f $Record.Exception.Message, $Record.FullyQualifiedErrorId, $Record.Exception.HResult, $Record.ScriptStackTrace)
}
