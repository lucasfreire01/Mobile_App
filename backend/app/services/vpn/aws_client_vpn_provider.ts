import { readConnections, type ReadConnections } from '#services/vpn/aws_client_vpn_connections'
import { resolveAwsClientVpnSession } from '#validators/aws_client_vpn'
import { Exception } from '@adonisjs/core/exceptions'
import { ensureAllowedSshAddress } from '#services/gateway_ssh_address_policy'
import type { AttachedVpnProvider } from '#services/vpn/types'

export default class AwsClientVpnProvider implements AttachedVpnProvider {
  readonly id = 'aws_client_vpn'
  readonly lifecycle = 'attached'
  readonly managementAddressMode = 'session'

  constructor(
    private readonly endpointId: string | undefined,
    private readonly region: string | undefined,
    private readonly readHealth: ReadConnections = readConnections
  ) {}

  async attachGateway(reference: string) {
    if (!(await this.resolveManagementAddress(reference))) {
      throw new Exception('No matching AWS Client VPN session is active.', {
        status: 422,
        code: 'E_AWS_CLIENT_VPN_SESSION_NOT_FOUND',
      })
    }
    return { connectorId: reference }
  }

  async resolveManagementAddress(connectorId: string, signal?: AbortSignal) {
    const { endpointId, region } = this
    if (!endpointId || !/^cvpn-endpoint-[0-9a-f]+$/.test(endpointId) || !region ||
        !/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/.test(region)) {
      throw new Exception('The AWS Client VPN endpoint and region must be configured.', {
        status: 503,
        code: 'E_VPN_PROVIDER_NOT_CONFIGURED',
      })
    }
    if (signal?.aborted) throw new Error('Gateway monitoring cancelled')
    let result: unknown
    try {
      result = await this.readHealth({ id: endpointId, region }, signal)
    } catch {
      if (signal?.aborted) throw new Error('Gateway monitoring cancelled')
      throw new Exception('AWS Client VPN session lookup failed.', {
        status: 503,
        code: 'E_AWS_CLIENT_VPN_SESSION_LOOKUP_FAILED',
      })
    }
    if (signal?.aborted) throw new Error('Gateway monitoring cancelled')
    const address = resolveAwsClientVpnSession(result, endpointId, connectorId)
    return address === null ? null : ensureAllowedSshAddress(address)
  }
}
