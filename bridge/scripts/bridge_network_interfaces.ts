import net from 'node:net'
import { networkInterfaces } from 'node:os'

export type LocalIPv4Interface = { name: string; address: string; netmask: string }
export function readInterfaces(): LocalIPv4Interface[] {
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
export const ignoredInterface =
  /virtual|loopback|bluetooth|tailscale|zerotier|vpn|tunnel|docker|podman|wsl|hyper-v|vethernet|bridge/i
export const ethernetPattern = /(^en[opsx]|^eth\d|ethernet|local area connection)/i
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

// Even when addresses were supplied by the installer, require one physical
// Ethernet identity. Its address can change later when ICS/DHCP reconfigures it.
export function selectedEthernetName() {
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
