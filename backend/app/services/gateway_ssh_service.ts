import type Gateway from '#models/gateway'
import {
  buildArmStaticRollbackCommand,
  buildCancelStaticRollbackCommand,
  buildDhcpEthernetCommand,
  buildDhcpFallbackCommand,
  buildDisableDhcpFallbackCommand,
  buildStaticEthernetCommand,
  type DhcpFallbackSettings,
  type StaticEthernetSettings,
  STATIC_ROLLBACK_TIMEOUT_SECONDS,
} from '#services/gateway_network_command_builder'
import { Exception } from '@adonisjs/core/exceptions'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { ensureAllowedSshAddress } from '#services/gateway_ssh_address_policy'
import GatewaySshTransport from '#services/gateway_ssh_transport'

export type {
  DhcpFallbackSettings,
  StaticEthernetSettings,
} from '#services/gateway_network_command_builder'

const HOSTNAME_COMMAND = 'hostname'
const NETWORK_CONFIG_COMMAND = 'uci show network'
// Gets the current WAN IP: `ip route get 1` returns the source address used to reach the internet.
// Example output: "1.0.0.0 via 192.168.11.1 dev eth0 src 192.168.11.10 uid 0"
const CURRENT_WAN_IP_COMMAND =
  "ip route get 1 2>/dev/null | grep -oE 'src [0-9.]+' | awk '{print $2}'"

export { getSshHostKeyFingerprint, isExpectedSshHostKey, createSshHostKeyVerifier } from '#services/gateway_ssh_transport'

export default class GatewaySshService extends GatewaySshTransport {
  /** One cancellable connection for both liveness and WAN observation. */
  async probeStatus(
    gateway: Gateway,
    signal: AbortSignal
  ): Promise<{ wanIpAddress: string | null }> {
    const client = await this.connect(gateway, signal)
    try {
      const wanIpAddress = await new Promise<string | null>((resolve) => {
        let settled = false
        let output = ''
        const finish = (ip: string | null) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', abort)
          client.removeListener('error', failed)
          client.removeListener('close', failed)
          resolve(ip)
        }
        const failed = () => finish(null)
        const abort = () => {
          client.destroy()
          finish(null)
        }
        signal.addEventListener('abort', abort, { once: true })
        client.once('error', failed)
        client.once('close', failed)
        if (signal.aborted) {
          abort()
          return
        }
        client.exec(CURRENT_WAN_IP_COMMAND, (error, stream) => {
          if (error) {
            finish(null)
            return
          }
          stream.on('data', (data: Buffer) => {
            output += data.toString()
            if (output.length > 512) {
              client.destroy()
              finish(null)
            }
          })
          stream.once('error', failed)
          stream.once('close', (code: number | null) => {
            const address = output.trim()
            finish(code === 0 && isIP(address) === 4 ? address : null)
          })
        })
      })
      return { wanIpAddress }
    } finally {
      client.destroy()
    }
  }

  async getHostname(gateway: Gateway): Promise<string> {
    const output = await this.runCommand(gateway, HOSTNAME_COMMAND, 'E_GATEWAY_SSH_COMMAND_FAILED')

    const hostname = output.trim()

    if (!hostname) {
      throw new Exception('Not hostname Gateway return ', {
        status: 502,
        code: 'E_GATEWAY_HOSTNAME_EMPTY',
      })
    }

    return hostname
  }

  async getEthernetConfig(gateway: Gateway): Promise<string> {
    const output = await this.runCommand(
      gateway,
      NETWORK_CONFIG_COMMAND,
      'E_GATEWAY_ETH_READ_FAILED'
    )

    return output.trim()
  }

  async setEthernetModeDhcp(gateway: Gateway): Promise<void> {
    await this.runCommand(gateway, buildDhcpEthernetCommand(), 'E_GATEWAY_ETH_COMMAND_FAILED')
  }

  async configureDhcpFallback(gateway: Gateway, settings: DhcpFallbackSettings): Promise<void> {
    await this.runCommand(
      gateway,
      buildDhcpFallbackCommand(settings),
      'E_GATEWAY_DHCP_FALLBACK_CONFIG_FAILED'
    )
  }

  async disableDhcpFallback(gateway: Gateway): Promise<void> {
    await this.runCommand(
      gateway,
      buildDisableDhcpFallbackCommand(),
      'E_GATEWAY_DHCP_FALLBACK_DISABLE_FAILED'
    )
  }

  async disableDhcpFallbackAtAddress(gateway: Gateway, address: string): Promise<void> {
    await this.runCommandAtAddress(
      gateway,
      address,
      buildDisableDhcpFallbackCommand(),
      'E_GATEWAY_DHCP_FALLBACK_DISABLE_FAILED'
    )
  }

  async armStaticRollback(gateway: Gateway, timeoutSeconds = STATIC_ROLLBACK_TIMEOUT_SECONDS) {
    const token = randomUUID()
    await this.runCommand(
      gateway,
      buildArmStaticRollbackCommand(token, timeoutSeconds),
      'E_GATEWAY_STATIC_ROLLBACK_ARM_FAILED'
    )
    return token
  }

  async cancelStaticRollback(gateway: Gateway, address: string, token: string): Promise<void> {
    await this.runCommandAtAddress(
      gateway,
      address,
      buildCancelStaticRollbackCommand(token),
      'E_GATEWAY_STATIC_ROLLBACK_CANCEL_FAILED'
    )
  }

  async setEthernetModeStatic(gateway: Gateway, settings: StaticEthernetSettings): Promise<void> {
    ensureAllowedSshAddress(settings.ipAddress)
    await this.runCommand(
      gateway,
      buildStaticEthernetCommand(settings),
      'E_GATEWAY_ETH_COMMAND_FAILED'
    )
  }

  async waitForConnection(
    gateway: Gateway,
    address: string,
    attempts = 12,
    delayMs = 5_000
  ): Promise<void> {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const client = await this.connectToAddress(
          address,
          this.getExpectedHostKeyFingerprint(gateway)
        )
        client.end()
        return
      } catch {
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
      }
    }

    throw new Exception('Gateway did not reconnect on its new static IP.', {
      status: 502,
      code: 'E_GATEWAY_STATIC_RECONNECT_FAILED',
    })
  }

  /**
   * Returns the current WAN IP address of the gateway.
   * Uses `ip route get 1` to find the source address used to reach the internet.
   * Returns null if the command fails or the output is empty/invalid.
   */
  async getCurrentWanIp(gateway: Gateway): Promise<string | null> {
    try {
      const output = await this.runCommand(
        gateway,
        CURRENT_WAN_IP_COMMAND,
        'E_GATEWAY_WAN_IP_FAILED'
      )
      const ip = output.trim()
      const octets = ip.split('.').map(Number)
      const isValidIpv4 =
        octets.length === 4 &&
        octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)

      return isValidIpv4 ? ip : null
    } catch {
      return null
    }
  }

  /**
   * Tests SSH connectivity. Resolves if connected, rejects otherwise.
   * Used by GatewayStatusJob to check online/offline status.
   */
  async ping(gateway: Gateway): Promise<void> {
    const client = await this.connect(gateway)
    client.end()
  }
}
