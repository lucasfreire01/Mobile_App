import net from 'node:net'

export function createTcpTunnels(bind: string, allowed: (address?: string) => boolean) {
  const tunnels = new Map<string, net.Server>()
  const allocatedPorts = new Map<string, number>()

  async function open(ip: string): Promise<number | undefined> {
    if (tunnels.size >= 64) return undefined
    const usedPorts = new Set(allocatedPorts.values())
    const port = Array.from({ length: 64 }, (_, i) => 8800 + i).find(
      (value) => !usedPorts.has(value)
    )
    if (port === undefined) return undefined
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
      return undefined
    }
    tunnels.set(ip, server)
    return port
  }

  function close(ip: string) {
    tunnels.get(ip)?.close()
    tunnels.delete(ip)
    allocatedPorts.delete(ip)
  }

  return { has: (ip: string) => tunnels.has(ip), open, close }
}
