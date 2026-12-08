import dgram from 'node:dgram'
import https from 'node:https'
import net from 'node:net'
import { readInterfaces, ignoredInterface, ethernetPattern } from './bridge_network_interfaces.ts'
import { createTcpTunnels } from './bridge_tcp_tunnels.ts'

export function createGatewayDiscovery(
  bind: string,
  ethernetName: string | undefined,
  allowed: (address?: string) => boolean,
  updateBindNetmask: (netmask: string) => void
) {
  const tunnels = createTcpTunnels(bind, allowed)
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
  function fastScan() {
    if (!activeFastScan) activeFastScan = runScan(true).finally(() => { activeFastScan = undefined })
    return activeFastScan
  }
  async function scan() {
    if (activeScan) return activeScan
    activeScan = runScan().finally(() => {
      activeScan = undefined
    })
    return activeScan
  }
  async function runScan(priorityOnly = false) {
    const currentInterfaces = readInterfaces()
    const currentBind = currentInterfaces.find((item) => item.address === bind)
    if (currentBind) updateBindNetmask(currentBind.netmask)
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
        tunnels.close(ip)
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
            const port = await tunnels.open(ip)
            if (port === undefined) continue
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
    console.log(`Discovery: ${new Set([...devices.values()].map(device => device.mac.toLowerCase())).size} gateway(s)`)
  }
  return { devices, scan, fastScan }
}
