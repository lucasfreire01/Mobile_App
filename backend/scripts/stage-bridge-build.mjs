import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const source = new URL('../../bridge/scripts/', import.meta.url)
const target = new URL('../build/bridge/scripts/', import.meta.url)
await mkdir(target, { recursive: true })
for (const file of [
  'gateway_lan_bridge.ts',
  'bridge_network_interfaces.ts',
  'bridge_gateway_discovery.ts',
  'bridge_tcp_tunnels.ts',
  'bridge_pairing_relay.ts',
  'validate_bridge_installation.ts',
  'package_gateway_bridge_linux.sh',
  'install_gateway_bridge_linux.sh',
  'install_gateway_bridge_from_stdin.sh',
  'gateway_dhcp.ts',
]) {
  await copyFile(fileURLToPath(new URL(file, source)), fileURLToPath(new URL(file, target)))
}
