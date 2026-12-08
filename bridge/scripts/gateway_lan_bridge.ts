function uniqueGateways() {
  const unique = new Map<string, (typeof devices extends Map<string, infer T> ? T : never)>()
  const preferred = process.env.SAGANEXUS_DHCP_IP
  for (const gateway of devices.values()) {
    const key = gateway.mac.toLowerCase()
    const existing = unique.get(key)
    if (!existing || (gateway.ip === preferred && existing.ip !== preferred) ||
        (existing.ip !== preferred && gateway.ip !== preferred && gateway.ip.localeCompare(existing.ip) < 0)) {
      unique.set(key, gateway)
    }
  }
  return [...unique.values()]
}

// Node 24: node scripts/gateway_lan_bridge.ts <Wi-Fi IP> <Ethernet IP>
// Discovery carries public identity only. Pairing uses the authenticated HTTPS relay.
import http from 'node:http'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { cpus, hostname } from 'node:os'
import { readFileSync } from 'node:fs'
import {
  BridgePairingRelay,
  bootstrapBridgeInstallation,
  prepareBridgeInstallation,
} from './bridge_pairing_relay.ts'
import { fileURLToPath } from 'node:url'
import { readInterfaces, isSameSubnet, resolveWiFiInterface, selectedEthernetName } from './bridge_network_interfaces.ts'
import { createGatewayDiscovery } from './bridge_gateway_discovery.ts'
export { isSameSubnet, resolveWiFiInterface } from './bridge_network_interfaces.ts'

const suppliedAddresses = process.argv.slice(2)
if (![0, 1, 2].includes(suppliedAddresses.length)) {
  throw new Error(
    'Pass either no arguments for automatic detection or both Wi-Fi and Ethernet IPv4 addresses'
  )
}
const wifiInterface = suppliedAddresses.length > 0 ? undefined : await resolveWiFiInterface()
const bind = suppliedAddresses.length > 0 ? suppliedAddresses[0] : wifiInterface!.address
const ethernet = suppliedAddresses.length === 2 ? suppliedAddresses[1] : undefined
if (!net.isIPv4(bind) || (ethernet && !net.isIPv4(ethernet))) throw new Error('IPv4 required')
let bindNetmask =
  wifiInterface?.netmask ??
  readInterfaces().find((item) => item.address === bind)?.netmask ??
  '255.255.255.0'
// The Windows installer selects a physical adapter by its hardware type. Keep
// scanning that exact adapter even when Windows uses a localized/custom name.
const ethernetName = process.env.SAGANEXUS_ETHERNET_INTERFACE ||
  (suppliedAddresses.length === 2 ? selectedEthernetName() : undefined)
if (process.env.SAGANEXUS_DHCP === '1') {
  process.env.SAGANEXUS_DHCP_BIND ||= ethernet ?? '0.0.0.0'
  await import('./gateway_dhcp.ts')
}
const { devices, scan, fastScan } = createGatewayDiscovery(
  bind, ethernetName, allowed, (netmask) => { bindNetmask = netmask }
)
export { scan, fastScan }
let pairingRelay: BridgePairingRelay | undefined
let pairingUpdating = false
const installationPath =
  process.env.SAGANEXUS_BRIDGE_CONFIG ?? fileURLToPath(new URL('./bridge.json', import.meta.url))
async function updatePairing(
  preparedInstallation?: Awaited<ReturnType<typeof prepareBridgeInstallation>> | null
) {
  if (pairingUpdating) return
  pairingUpdating = true
  try {
    if (!pairingRelay) {
      try {
        const installation =
          preparedInstallation === undefined
            ? await prepareBridgeInstallation(installationPath)
            : preparedInstallation
        if (!installation) return
        console.log('Backend activation OK')
        activationError = undefined
        pairingRelay = new BridgePairingRelay(installation.apiUrl, {
          identity: installation.identity,
          onEvent: (event) => console.log(`Pareamento: ${event}`),
        })
      } catch (error) {
        reportActivationError(error)
        // Discovery remains available; retry automatically when installation/network is ready.
        return
      }
    }
    await pairingRelay.tick(uniqueGateways())
  } finally {
    pairingUpdating = false
  }
}

function pcModel() {
  if (process.platform === 'win32') {
    try {
      const value = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-CimInstance Win32_ComputerSystem).Model',
        ],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      ).trim()
      if (value) return value
    } catch {}
  }
  for (const path of [
    '/sys/class/dmi/id/product_name',
    '/sys/devices/virtual/dmi/id/product_name',
  ]) {
    try {
      const value = readFileSync(path, 'utf8').trim()
      if (value && value !== 'System Product Name' && value !== 'To Be Filled By O.E.M.')
        return value
    } catch {}
  }
  return `${hostname()} (${cpus()[0]?.model ?? 'PC'})`
}
const pcIdentity = {
  model: pcModel(),
  username: process.env.USERNAME || process.env.USER || hostname(),
}
function allowed(address = '') {
  const source = address.startsWith('::ffff:') ? address.slice(7) : address
  return (
    source === '127.0.0.1' ||
    source === '::1' ||
    source === bind ||
    isSameSubnet(source, bind, bindNetmask)
  )
}
// Open discovery HTTP :8787 immediately so the app finds the PC while gateways are scanned.
let activationError: string | undefined
function reportActivationError(error: unknown) {
  const e = error as NodeJS.ErrnoException
  const detail = e?.code === 'ENOENT'
    ? 'Awaiting pairing configuration (ENOENT)'
    : error instanceof Error ? error.message : String(error)
  if (detail !== activationError) {
    activationError = detail
    if (e?.code === 'ENOENT') console.log('Backend: ' + detail)
    else console.warn('Backend activation error: ' + detail)
  }
}
const initialInstallation = prepareBridgeInstallation(installationPath).catch((error) => {
  reportActivationError(error)
  return null
})
const discoveryServer = http.createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!allowed(req.socket.remoteAddress)) {
    res.writeHead(404).end()
    return
  }
  if (req.method === 'POST' && req.url === '/saganexus-bootstrap') {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 4096) req.destroy()
    })
    req.on('end', async () => {
      try {
        const input = JSON.parse(body)
        const installation = await bootstrapBridgeInstallation(installationPath, input)
        await updatePairing(installation)
        res.writeHead(204).end()
      } catch (error) {
        reportActivationError(error)
        res.writeHead(400).end()
      }
    })
    return
  }
  if (req.method !== 'GET' || req.url !== '/saganexus-discovery') {
    res.writeHead(404).end()
    return
  }
  res.setHeader('Content-Type', 'application/json')
  res.end(
    JSON.stringify({
      service: 'saganexus-lan-bridge-v1',
      pc: pcIdentity,
      gateways: uniqueGateways(),
      ...(pairingRelay?.publicSession() ? { pairing: pairingRelay.publicSession() } : {}),
    })
  )
})
discoveryServer.on?.('error', (error: Error) => {
  console.error(`Bridge HTTP server error on ${bind}:8787: ${error.stack ?? error.message}`)
  process.exit(1)
})
discoveryServer.listen(8787, bind, () => console.log(`Bridge listening at ${bind}:8787`))
setInterval(() => void updatePairing(), 4000)
setInterval(() => {
  void fastScan().then(() => updatePairing()).catch(() => {})
}, 2000)
await scan()
await updatePairing(await initialInstallation)
const timer = setInterval(() => {
  clearInterval(timer)
  void repeat()
}, 30000)
async function repeat() {
  await scan()
  setTimeout(() => void repeat(), 30000)
}
process.on('SIGINT', () => process.exit(0))
