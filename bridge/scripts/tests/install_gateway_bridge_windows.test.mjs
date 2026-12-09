import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const installPath = fileURLToPath(new URL('../install_gateway_bridge_windows.ps1', import.meta.url))
const startPath = fileURLToPath(new URL('../start_gateway_bridge_windows.ps1', import.meta.url))
const packagePath = fileURLToPath(new URL('../package_gateway_bridge_windows.ps1', import.meta.url))

test('Windows bridge scripts satisfy networking, firewall, DHCP and syntax invariants', async () => {
  const install = await readFile(installPath, 'utf8')
  const start = await readFile(startPath, 'utf8')

  assert.equal(install.includes('$icsProcess'), false, 'ICS must not check an unassigned $icsProcess variable')
  assert.equal(install.includes('127\\. '), false, 'IPv4 loopback regex must not contain a stray space')
  assert.equal(install.includes("-Name 'Ethernet*'"), false, 'ICS Ethernet detection must not depend on localized adapter name')
  assert.match(install, /-Profile Private,Public/)
  assert.match(install, /\$ethernet = @\(Get-PhysicalEthernetAdapters\)/)
  assert.match(install, /\$ethernetAdapters = @\(Get-PhysicalEthernetAdapters\)/)

  assert.match(install, /Start-Service -Name SharedAccess -ErrorAction Stop/)
  assert.match(install, /WaitForStatus\('Running'/)
  assert.match(install, /if \(-not \x60\$public.SharingEnabled.*EnableSharing\(0\)/)
  assert.match(install, /if \(-not \x60\$private.SharingEnabled.*EnableSharing\(1\)/)
  assert.match(install, /SharingConnectionType -ne 0 -or -not .*SharingEnabled.*SharingConnectionType -ne 1.*throw/)
  assert.match(install, /if \(\$ethernet.Count -gt 0\) \{ throw \}/)

  assert.match(install, /SAGANEXUS_DHCP='0'/)
  assert.doesNotMatch(install, /SAGANEXUS_DHCP='1'/)
  assert.match(install, /while \(-not `\$wifiIp\)/)
  assert.match(install, /Waiting for Wi-Fi IPv4/)
  assert.match(install, /SharedAccess -StartupType Automatic/)
  assert.match(install, /-RestartCount 999/)
  assert.match(install, /-ExecutionTimeLimit \(/)
  assert.equal(install.match(/^\$command = /gm)?.length, 1, 'Scheduled task command must not be overwritten by a duplicate line')
  assert.match(install, /tailscale\|zerotier\|vpn\|tunnel/)
  assert.match(start, /tailscale\|zerotier\|vpn\|tunnel/)
  assert.match(start, /\^\(127\\\.|169\\\.254\\\.\)/)

  if (process.platform === 'win32') {
    const check = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$errors = $null; foreach ($f in @('${installPath}','${startPath}','${packagePath}')) { [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$errors); if ($errors.Count) { $errors | ForEach-Object { Write-Error $_ }; exit 1 } }`,
      ],
      { encoding: 'utf8' }
    )
    assert.equal(check.status, 0, check.stderr || check.stdout)
  }
})

test('uninstaller restores recorded network ownership, never guesses legacy settings', async () => {
  const install = await readFile(installPath, 'utf8')
  const uninstall = await readFile(new URL('../uninstall_gateway_bridge_windows.ps1', import.meta.url), 'utf8')
  assert.ok(install.indexOf('network-state.json') < install.indexOf('EnableSharing(0)'))
  assert.match(install, /ownedPublic/)
  assert.match(install, /ownedPrivate/)
  assert.match(uninstall, /if \(-not \$item.owned\) \{ continue \}/)
  assert.match(uninstall, /DisableSharing/)
  assert.match(uninstall, /beforeAddresses/)
  assert.match(uninstall, /beforeDhcp/)
  assert.ok(uninstall.indexOf('Legacy installation has no network ownership record') < uninstall.indexOf('Unregister-ScheduledTask'))
})

test('ICS recovery verifies DHCP and only repairs owned inactive hotspot conflicts', async () => {
  const install = await readFile(installPath, 'utf8')
  assert.match(install, /Get-NetUDPEndpoint -LocalPort 67/)
  assert.match(install, /\$listeners\.LocalAddress -contains \$address\.IPAddress/)
  assert.match(install, /\$address|AddressState -eq 'Preferred'/)
  assert.match(install, /-not \$ownership\.ownedPublic -or -not \$ownership\.ownedPrivate/)
  assert.match(install, /\$virtual\.Status -ne 'Disconnected'/)
  assert.match(install, /Wi-Fi Direct Virtual Adapter/)
  assert.match(install, /\$conflict\.AddressState -ne 'Tentative'/)
  assert.match(install, /Unrelated ICS sharing detected/)
  assert.match(install, /Get-NetIPAddress -InterfaceIndex \$virtual\.ifIndex -IPAddress '192\.168\.137\.1'/)
  assert.ok(install.indexOf('ICS recovery refused: sharing') < install.indexOf('Stop-Service icssvc'))
  assert.match(install, /\$ethernetAddress = Wait-IcsEthernet/)
})
