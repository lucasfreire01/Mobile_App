import type Gateway from '#models/gateway'
import env from '#start/env'
import { Exception } from '@adonisjs/core/exceptions'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Client } from 'ssh2'
import { ensureAllowedSshAddress } from '#services/gateway_ssh_address_policy'
import { gatewayVpnResources, resolveVpnProvider } from '#services/vpn/registry'

const SSH_COMMAND_TIMEOUT_MS = 30_000

export function getSshHostKeyFingerprint(hostKey: Buffer) {
  return `SHA256:${createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '')}`
}

export function isExpectedSshHostKey(hostKey: Buffer, expectedFingerprint: string) {
  return getSshHostKeyFingerprint(hostKey) === expectedFingerprint.replace(/=+$/, '')
}

export function createSshHostKeyVerifier(expectedFingerprint: string) {
  let rejected = false

  return {
    verify(hostKey: Buffer) {
      const matches = isExpectedSshHostKey(hostKey, expectedFingerprint)
      rejected ||= !matches
      return matches
    },
    wasRejected() {
      return rejected
    },
  }
}

export default class GatewaySshTransport {
  constructor(private readonly clientFactory: () => Client = () => new Client()) {}
  ensureConnectionAddress(gateway: Gateway) {
    if (!gateway.managementIpAddress) {
      throw new Exception('Missing gateway management IP for SSH', {
        status: 422,
        code: 'E_GATEWAY_IP_REQUIRED',
      })
    }

    return ensureAllowedSshAddress(gateway.managementIpAddress)
  }

  readPrivateKey() {
    return readFileSync(env.get('BROWAN_SSH_KEY_PATH'))
  }

  protected getExpectedHostKeyFingerprint(gateway: Gateway) {
    if (!gateway.sshHostKeyFingerprint) {
      throw new Exception('Gateway SSH host key fingerprint is not configured.', {
        status: 422,
        code: 'E_GATEWAY_SSH_HOST_KEY_NOT_PINNED',
      })
    }

    return gateway.sshHostKeyFingerprint
  }

  protected async resolveConnectionAddress(gateway: Gateway, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new Error('Gateway monitoring cancelled')
    const provider = gateway.vpnProvider ? await resolveVpnProvider(gateway.vpnProvider) : undefined
    if (!provider?.resolveManagementAddress) return this.ensureConnectionAddress(gateway)

    const connectorId = gatewayVpnResources(gateway).connectorId
    if (!connectorId) {
      throw new Exception('Gateway has no VPN connector', {
        status: 422,
        code: 'E_GATEWAY_NO_CONNECTOR',
      })
    }

    const address = await provider.resolveManagementAddress(connectorId, signal)
    if (!address) {
      throw new Exception('Gateway has no active VPN management address.', {
        status: 503,
        code: 'E_GATEWAY_VPN_SESSION_UNAVAILABLE',
      })
    }
    return ensureAllowedSshAddress(address)
  }

  async connect(gateway: Gateway, signal?: AbortSignal): Promise<Client> {
    const host = await this.resolveConnectionAddress(gateway, signal)
    return this.connectToAddress(host, this.getExpectedHostKeyFingerprint(gateway), signal)
  }

  async connectToAddress(
    host: string,
    expectedHostKeyFingerprint: string,
    signal?: AbortSignal
  ): Promise<Client> {
    ensureAllowedSshAddress(host)
    if (signal?.aborted) throw new Error('Gateway monitoring cancelled')
    const privateKey = this.readPrivateKey()
    const hostKeyVerifier = createSshHostKeyVerifier(expectedHostKeyFingerprint)

    return new Promise((resolve, reject) => {
      const client = this.clientFactory()
      const abort = () => {
        client.destroy()
        reject(new Error('Gateway monitoring cancelled'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      client.once('close', () => signal?.removeEventListener('abort', abort))

      client.once('ready', () => {
        signal?.removeEventListener('abort', abort)
        resolve(client)
      })

      client.once('error', (err: Error) => {
        signal?.removeEventListener('abort', abort)
        client.destroy()
        reject(
          new Exception(
            hostKeyVerifier.wasRejected()
              ? 'Gateway SSH host key fingerprint does not match the registered gateway.'
              : `SSH connection failed: ${err.message}`,
            {
              status: 502,
              code: hostKeyVerifier.wasRejected()
                ? 'E_GATEWAY_SSH_HOST_KEY_MISMATCH'
                : 'E_GATEWAY_SSH_CONNECTION_FAILED',
            }
          )
        )
      })

      try {
        client.connect({
          host,
          port: env.get('BROWAN_SSH_PORT'),
          username: env.get('BROWAN_SSH_USERNAME'),
          privateKey,
          readyTimeout: 10_000,
          hostVerifier: (hostKey: Buffer) => hostKeyVerifier.verify(hostKey),
        })
      } catch (error) {
        signal?.removeEventListener('abort', abort)
        client.destroy()
        reject(error)
      }
    })
  }

  protected async runCommand(gateway: Gateway, command: string, errorCode: string): Promise<string> {
    return this.runCommandAtAddress(
      gateway,
      await this.resolveConnectionAddress(gateway),
      command,
      errorCode
    )
  }

  protected async runCommandAtAddress(
    gateway: Gateway,
    address: string,
    command: string,
    errorCode: string
  ): Promise<string> {
    const client = await this.connectToAddress(address, this.getExpectedHostKeyFingerprint(gateway))

    return new Promise((resolve, reject) => {
      let settled = false
      const timeout = setTimeout(() => {
        finish(
          new Exception('Gateway command timed out.', {
            status: 504,
            code: 'E_GATEWAY_SSH_COMMAND_TIMEOUT',
          })
        )
      }, SSH_COMMAND_TIMEOUT_MS)

      const finish = (error?: Error, output?: string) => {
        if (settled) return

        settled = true
        clearTimeout(timeout)
        client.end()

        if (error) {
          reject(error)
          return
        }

        resolve(output ?? '')
      }

      client.exec(command, (error, stream) => {
        if (error) {
          finish(
            new Exception('Cannot run command on gateway', {
              status: 502,
              code: errorCode,
            })
          )
          return
        }

        let output = ''

        stream.on('data', (data: Buffer) => {
          output += data.toString()
        })

        stream.stderr.on('data', (data: Buffer) => {
          output += data.toString()
        })

        stream.on('close', (code: number | null) => {
          if (code === 0) {
            finish(undefined, output)
            return
          }

          finish(
            new Exception(`Gateway command failed: ${output.trim()}`, {
              status: 502,
              code: errorCode,
            })
          )
        })
      })
    })
  }

}
