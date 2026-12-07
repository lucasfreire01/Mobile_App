import dgram from 'node:dgram'
import { isIPv4 } from 'node:net'

const server = dgram.createSocket('udp4')
const gatewayIp = process.env.SAGANEXUS_DHCP_IP ?? '192.168.250.2'
const serverIp = process.env.SAGANEXUS_DHCP_SERVER ?? '192.168.250.1'
const dnsServers = (process.env.SAGANEXUS_DHCP_DNS ?? '1.1.1.1,8.8.8.8').split(',').map(s => s.trim())
if (dnsServers.length < 1 || dnsServers.length > 4 || !dnsServers.every(isIPv4)) throw new Error('Invalid DHCP DNS configuration')
const mask = Buffer.from([255, 255, 255, 0])

function ip(value: string) {
  return Buffer.from(value.split('.').map(Number))
}

function option(code: number, value: Buffer) {
  return Buffer.concat([Buffer.from([code, value.length]), value])
}

server.on('message', (request, remote) => {
  if (request.length < 240 || request.readUInt8(0) !== 1) return
  const xid = request.subarray(4, 8)
  const cookie = request.readUInt32BE(236)
  if (cookie !== 0x63825363) return
  const messageType = request.indexOf(53, 240) >= 0 ? request[request.indexOf(53, 240) + 2] : 0
  if (messageType !== 1 && messageType !== 3) return

  const response = Buffer.alloc(300)
  response.writeUInt8(2, 0)
  response.writeUInt8(1, 1)
  response.writeUInt8(6, 2)
  xid.copy(response, 4)
  ip(gatewayIp).copy(response, 16)
  ip(serverIp).copy(response, 20)
  request.copy(response, 28, 28, 44)
  response.writeUInt32BE(0x63825363, 236)
  let cursor = 240
  for (const item of [
    option(53, Buffer.from([messageType === 1 ? 2 : 5])),
    option(54, ip(serverIp)),
    option(51, Buffer.from([0, 0, 0, 300])),
    option(1, mask),
    option(3, ip(serverIp)),
    option(6, Buffer.concat(dnsServers.map(ip))),
  ]) { item.copy(response, cursor); cursor += item.length }
  response[cursor] = 255
  const destination = remote.address === '0.0.0.0' ? '255.255.255.255' : remote.address
  server.send(response.subarray(0, cursor + 1), 68, destination)
})

server.on('error', (error) => {
  console.warn(`DHCP server unavailable: ${error.message}`)
})

server.bind(67, process.env.SAGANEXUS_DHCP_BIND ?? '0.0.0.0', () => {
  server.setBroadcast(true)
  console.log(`DHCP listening: ${serverIp} -> ${gatewayIp}`)
})
