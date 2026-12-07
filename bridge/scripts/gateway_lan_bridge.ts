// Node 24: node scripts/gateway_lan_bridge.ts <Wi-Fi IP> <Ethernet IP>
// Discovery carries public identity only. Pairing uses the authenticated HTTPS relay.
import http from 'node:http'
import dgram from 'node:dgram'
import https from 'node:https'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { cpus, hostname, networkInterfaces } from 'node:os'
import { readFileSync } from 'node:fs'
import {
  BridgePairingRelay,
  bootstrapBridgeInstallation,
  prepareBridgeInstallation,
} from './bridge_pairing_relay.ts'
import { fileURLToPath } from 'node:url'

type LocalIPv4Interface = { name: string; address: string; netmask: string }
function readInterfaces(): LocalIPv4Interface[] {
  return Object.entries(networkInterfaces()).flatMap(([name, records]) =>
    (records ?? [])
      .filter(
        (record) =>
          !record.internal &&
          record.family === 'IPv4' &&
          net.isIPv4(record.address) &&
          net.isIPv4(record.netmask)
      )
      .map((record) => ({ name, address: record.address, netmask: record.netmask }))
  )
}
const ignoredInterface =
  /virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge/i
const ethernetPattern = /(^en[opsx]|^eth\d|ethernet|local area connection)/i
const wifiPattern = /(^wl|wi-?fi|wlan|wireless|sem fio)/i

function ipv4ToInt(address: string): number {
  return (
    address
      .split('.')
      .map(Number)
      .reduce((value, octet) => ((value << 8) | octet) >>> 0, 0) >>> 0
  )
}

export function isSameSubnet(address: string, networkAddress: string, netmask: string): boolean {
  if (!net.isIPv4(address) || !net.isIPv4(networkAddress) || !net.isIPv4(netmask)) return false
  const mask = ipv4ToInt(netmask)
  if (mask === 0) return false
  return ((ipv4ToInt(address) & mask) >>> 0) === ((ipv4ToInt(networkAddress) & mask) >>> 0)
}

export async function resolveWiFiInterface(options?: {
  waitMs?: number
  intervalMs?: number
  read?: () => LocalIPv4Interface[]
}): Promise<LocalIPv4Interface> {
  const waitMs = Math.max(0, options?.waitMs ?? Number(process.env.SAGANEXUS_WIFI_WAIT_MS ?? 60_000))
  const intervalMs = Math.max(10, options?.intervalMs ?? 2000)
  const read = options?.read ?? readInterfaces
  const deadline = Date.now() + waitMs
  let waitingLogged = false
  while (true) {
    const candidates = read()
    const matches = candidates.filter(
      (item) => !ignoredInterface.test(item.name) && wifiPattern.test(item.name)
    )
    if (matches.length === 1) return matches[0]
    if (matches.length > 1 || Date.now() >= deadline) {
      const choices = matches.map((item) => `${item.name}=${item.address}`).join(', ') || 'none'
      throw new Error(
        `Expected one Wi-Fi IPv4 interface, found ${choices}. Pass Wi-Fi and Ethernet IPs explicitly to override.`
      )
    }
    if (!waitingLogged) {
      console.log('Waiting for Wi-Fi IPv4 interface...')
      waitingLogged = true
    }
    const pause = Math.min(intervalMs, Math.max(1, deadline - Date.now()))
    await new Promise((resolve) => setTimeout(resolve, pause))
  }
}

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
// Even when addresses were supplied by the installer, require one physical
// Ethernet identity. Its address can change later when ICS/DHCP reconfigures it.
function selectedEthernetName() {
  const matches = readInterfaces().filter(
    (item) => !ignoredInterface.test(item.name) && ethernetPattern.test(item.name)
  )
  const names = [...new Set(matches.map((item) => item.name))]
  if (names.length > 1) {
    const choices = matches.map((item) => `${item.name}=${item.address}`).join(', ')
    throw new Error(`Expected one Ethernet IPv4 interface, found ${choices}.`)
  }
  return names[0]
}
// The Windows installer selects a physical adapter by its hardware type. Keep
// scanning that exact adapter even when Windows uses a localized/custom name.
const ethernetName = process.env.SAGANEXUS_ETHERNET_INTERFACE ||
  (suppliedAddresses.length === 2 ? selectedEthernetName() : undefined)
if (process.env.SAGANEXUS_DHCP === '1') {
  process.env.SAGANEXUS_DHCP_BIND ||= ethernet ?? '0.0.0.0'
  await import('./gateway_dhcp.ts')
}
const MAX_HOSTS_PER_NETWORK = 4096
const MAX_CANDIDATES = 8192
const devices = new Map<
  string,
  { ip: string; model: string; mac: string; serial: string; port: number }
>()
type GatewayAnnouncement = { ip: string; mac: string; serial: string }
const announcedGateways = new Map<string, GatewayAnnouncement>()
const discoverySocket = dgram.createSocket('udp4')
discoverySocket.on('message', (message, remote) => {
  try {
    const value = JSON.parse(message.toString()) as Record<string, unknown>
    if (
      value.service === 'saganexus-gateway-discovery-v1' &&
      typeof value.ip === 'string' &&
      value.ip === remote.address &&
      net.isIPv4(value.ip) &&
      typeof value.prefix === 'number' &&
      Number.isInteger(value.prefix) &&
      value.prefix >= 1 &&
      value.prefix <= 32 &&
      typeof value.mac === 'string' &&
      /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value.mac) &&
      typeof value.serial === 'string' &&
      value.serial.length <= 128
    )
      announcedGateways.set(value.ip, {
        ip: value.ip,
        mac: value.mac.toLowerCase(),
        serial: value.serial,
      })
  } catch {}
})
discoverySocket.on('error', (error) =>
  console.warn(`Gateway beacon listener unavailable: ${error.message}`)
)
discoverySocket.bind(8786, '0.0.0.0', () => discoverySocket.setBroadcast(true))
const tunnels = new Map<string, net.Server>()
const allocatedPorts = new Map<string, number>()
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
        pairingRelay = new BridgePairingRelay(installation.apiUrl, {
          identity: installation.identity,
          onEvent: (event) => console.log(`Pareamento: ${event}`),
        })
      } catch {
        // Discovery remains available; retry automatically when installation/network is ready.
        return
      }
    }
    await pairingRelay.tick([...devices.values()])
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
function identity(ip: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    // Self-signed firmware certificates are accepted ONLY for public discovery.
    // No enrollment code or credentials are sent by this request.
    const request = https.get(
      {
        hostname: ip,
        path: '/cgi-bin/saganexus_enroll.cgi?identity=1',
        rejectUnauthorized: false,
        timeout: 1800,
      },
      (response) => {
        let body = ''
        response.on('data', (chunk) => {
          body += chunk
          if (body.length > 4096) request.destroy()
        })
        response.on('end', () => {
          try {
            resolve(response.statusCode === 200 ? JSON.parse(body) : null)
          } catch {
            resolve(null)
          }
        })
        response.on('error', () => resolve(null))
      }
    )
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(null))
  })
}
const probing = new Set<string>()
const missed = new Map<string, number>()
let activeScan: Promise<void> | undefined
let activeFastScan: Promise<void> | undefined
export function fastScan() {
  if (!activeFastScan) activeFastScan = runScan(true).finally(() => { activeFastScan = undefined })
  return activeFastScan
}
export async function scan() {
  if (activeScan) return activeScan
  activeScan = runScan().finally(() => {
    activeScan = undefined
  })
  return activeScan
}
async function runScan(priorityOnly = false) {
  const currentInterfaces = readInterfaces()
  const currentBind = currentInterfaces.find((item) => item.address === bind)
  if (currentBind) bindNetmask = currentBind.netmask
  const ethernetInterface = ethernetName
    ? currentInterfaces.filter((item) => item.name === ethernetName)
    : currentInterfaces.filter(
        (item) => !ignoredInterface.test(item.name) && ethernetPattern.test(item.name)
      )
  const networks = ethernetInterface.map(({ address, netmask }) => {
    const ip = address.split('.').map(Number)
    const mask = netmask.split('.').map(Number)
    const network = ip.map((octet, index) => octet & mask[index])
    const hostCount = Math.min(
      MAX_HOSTS_PER_NETWORK,
      2 **
        (32 -
          mask.reduce((value, octet) => value + octet.toString(2).split('0').join('').length, 0))
    )
    return { network, hostCount }
  })
  const queue = [
    ...(process.env.SAGANEXUS_DHCP_IP ? [process.env.SAGANEXUS_DHCP_IP] : []),
    ...devices.keys(),
    ...announcedGateways.keys(),
    ...(priorityOnly ? [] : networks.flatMap(({ network, hostCount }) =>
      Array.from({ length: hostCount }, (_, offset) => {
        const value = network.reduce(
          (result, octet, index) => result + (octet << (24 - index * 8)),
          offset
        )
        return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.')
      })
    )),
  ].filter(
    (ip, index, ips) =>
      net.isIPv4(ip) && ip !== bind && !currentInterfaces.some(item => item.address === ip) &&
      index < MAX_CANDIDATES && ips.indexOf(ip) === index
  )
  function recordFailure(ip: string) {
    if (!devices.has(ip)) return
    const count = (missed.get(ip) ?? 0) + 1
    missed.set(ip, count)
    if (!priorityOnly || count >= 3) {
      devices.delete(ip)
      tunnels.get(ip)?.close()
      tunnels.delete(ip)
      allocatedPorts.delete(ip)
      missed.delete(ip)
    }
  }
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (let ip = queue.shift(); ip; ip = queue.shift()) {
        if (probing.has(ip)) continue
        probing.add(ip)
        try {
        const data = await identity(ip)
        if (
          !data ||
          typeof data.model !== 'string' ||
          typeof data.mac !== 'string' ||
          !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(data.mac)
        ) {
          recordFailure(ip)
          continue
        }
        const announcement = announcedGateways.get(ip)
        if (
          announcement &&
          (data.mac.toLowerCase() !== announcement.mac ||
            (announcement.serial && data.serial !== announcement.serial))
        ) {
          recordFailure(ip)
          continue
        }
        missed.delete(ip)
        if (!tunnels.has(ip)) {
          if (tunnels.size >= 64) continue
          const usedPorts = new Set(allocatedPorts.values())
          const port = Array.from({ length: 64 }, (_, i) => 8800 + i).find(
            (value) => !usedPorts.has(value)
          )
          if (port === undefined) continue
          allocatedPorts.set(ip, port)
          const server = net.createServer((client) => {
            if (!allowed(client.remoteAddress)) {
              client.destroy()
              return
            }
            const upstream = net.connect(443, ip)
            client.setTimeout(60000, () => client.destroy())
            upstream.setTimeout(60000, () => upstream.destroy())
            client.on('error', () => upstream.destroy())
            upstream.on('error', () => client.destroy())
            client.on('close', () => upstream.destroy())
            upstream.on('close', () => client.destroy())
            client.pipe(upstream).pipe(client)
          })
          try {
            await new Promise<void>((resolve, reject) => {
              server.once('error', reject)
              server.listen(port, bind, resolve)
            })
          } catch {
            allocatedPorts.delete(ip)
            continue
          }
          tunnels.set(ip, server)
          devices.set(ip, {
            ip,
            model: data.model,
            mac: data.mac,
            serial: typeof data.serial === 'string' ? data.serial : '',
            port,
          })
        }
        } finally { probing.delete(ip) }
      }
    })
  )
  console.log(`Discovery: ${devices.size} gateway(s)`)
}
// Open discovery HTTP :8787 immediately so the app finds the PC while gateways are scanned.
const initialInstallation = prepareBridgeInstallation(installationPath).catch(() => null)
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
      } catch {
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
      gateways: [...devices.values()],
      ...(pairingRelay?.publicSession() ? { pairing: pairingRelay.publicSession() } : {}),
    })
  )
})
discoveryServer.on?.('error', (error: Error) => {
  console.error(`Bridge HTTP server error on ${bind}:8787: ${error.message}`)
  process.exit(1)
})
discoveryServer.listen(8787, bind)
console.log(`Bridge listening at ${bind}:8787`)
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
