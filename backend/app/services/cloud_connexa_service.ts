import env from '#start/env'
import { Exception } from '@adonisjs/core/exceptions'
import { createHash } from 'node:crypto'

type TokenCache = { value: string; expiresAt: number; accountIdentity: string }

export type GatewayVpnResources = {
  networkId: string
  connectorId: string
  ipServiceId: string
}

type ExistingIpService = {
  id?: string
  type?: string
  networkItemId?: string
  routes?: Array<{ subnet?: string; value?: string }>
  network?: { id?: string; connectors?: Array<{ id?: string }> }
  connector?: { id?: string }
  connectors?: Array<{ id?: string }>
}

export default class CloudConnexaService {
  // Shared across instances: token is valid for ~12h
  private static token: TokenCache | null = null

  ensureConfigured() {
    if (
      !env.get('CLOUDCONNEXA_BASE_URL') ||
      !env.get('CLOUDCONNEXA_CLIENT_ID') ||
      !env.get('CLOUDCONNEXA_CLIENT_SECRET')
    ) {
      throw new Exception('CloudConnexa provider credentials are not configured.', {
        status: 503,
        code: 'E_VPN_PROVIDER_NOT_CONFIGURED',
      })
    }
  }

  /** Stable, non-secret identity for the configured CloudConnexa account. */
  accountIdentity(): string {
    this.ensureConfigured()
    const value = [
      env.get('CLOUDCONNEXA_BASE_URL')!.replace(/\/$/, ''),
      env.get('CLOUDCONNEXA_CLIENT_ID'),
      env.get('CLOUDCONNEXA_ACCESS_GROUP_ID') ?? '',
      env.get('CLOUDCONNEXA_REGION') ?? '',
    ].join('|')
    const identity = createHash('sha256').update(value).digest('hex')
    if (CloudConnexaService.token && CloudConnexaService.token.accountIdentity !== identity) {
      CloudConnexaService.token = null
    }
    return identity
  }

  private get baseUrl() {
    this.ensureConfigured()
    return env.get('CLOUDCONNEXA_BASE_URL')!.replace(/\/$/, '')
  }

  private async getToken(): Promise<string> {
    const cached = CloudConnexaService.token
    const identity = this.accountIdentity()
    if (cached && cached.accountIdentity === identity && cached.expiresAt > Date.now() + 60_000)
      return cached.value

    const basic = Buffer.from(
      `${env.get('CLOUDCONNEXA_CLIENT_ID')}:${env.get('CLOUDCONNEXA_CLIENT_SECRET')!.release()}`
    ).toString('base64')

    const res = await fetch(`${this.baseUrl}/api/v1/oauth/token?grant_type=client_credentials`, {
      signal: AbortSignal.timeout(10_000),
      method: 'POST',
      headers: { Authorization: `Basic ${basic}` },
    })
    if (!res.ok) throw this.error('POST', '/api/v1/oauth/token', res.status)

    const data = (await res.json()) as { access_token: string; expires_in: number }
    CloudConnexaService.token = {
      value: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      accountIdentity: identity,
    }
    return data.access_token
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    asText = false
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      signal: AbortSignal.timeout(10_000),
      method,
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })

    if (method === 'DELETE' && res.status === 404) return undefined as T
    if (!res.ok) {
      const upstreamBody = await this.readSafeErrorBody(res)
      throw this.error(method, path, res.status, upstreamBody)
    }
    if (res.status === 204) return undefined as T
    return (asText ? await res.text() : await res.json()) as T
  }

  private async readSafeErrorBody(res: Response): Promise<unknown> {
    let text = ''
    try {
      text = await res.text()
      if (!text) return undefined
      const parsed: unknown = JSON.parse(text)
      return this.sanitizeErrorBody(parsed)
    } catch {
      return this.sanitizeErrorBody(text)
    }
  }

  private sanitizeErrorBody(value: unknown): unknown {
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => this.sanitizeErrorBody(item))
    if (!value || typeof value !== 'object') {
      return typeof value === 'string' ? value.slice(0, 500) : value
    }

    const secretKey = /token|secret|password|authorization|client[_-]?id|access[_-]?key/i
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 40)
        .map(([key, item]) => [
          key,
          secretKey.test(key) ? '[REDACTED]' : this.sanitizeErrorBody(item),
        ])
    )
  }

  private error(method: string, path: string, upstreamStatus: number, upstreamBody?: unknown) {
    const error = new Exception(
      `CloudConnexa ${method} ${path} rejected the request (HTTP ${upstreamStatus}).`,
      {
        status: 502,
        code: `E_CLOUDCONNEXA_${upstreamStatus}`,
      }
    )
    Object.assign(error, {
      upstreamMethod: method,
      upstreamPath: path,
      upstreamStatus,
      upstreamBody,
    })
    return error
  }

  /**
   * Creates Network + Connector + IP Service and grants access to the backend.
   * Rolls back (deletes the Network) if any step fails.
   */
  async createGatewayResources(
    name: string,
    managementIp: string,
    onNetworkCreated?: (networkId: string) => Promise<void>
  ): Promise<GatewayVpnResources> {
    const existing = await this.findExistingGatewayResources(managementIp)
    if (existing) {
      return existing
    }

    const network = await this.request<{ id: string; connectors: { id: string }[] }>(
      'POST',
      '/api/v1/networks',
      {
        name,
        description: `Gateway ${name} (mobile_vpn)`,
        internetAccess: 'SPLIT_TUNNEL_ON',
        egress: false,
        tunnelingProtocol: 'OPENVPN',
        connectors: [
          { name: `${name}-connector`, vpnRegionId: env.get('CLOUDCONNEXA_REGION', 'br-gru') },
        ],
      }
    )

    try {
      await onNetworkCreated?.(network.id)
      const ipService = await this.request<{ id: string }>(
        'POST',
        `/api/v1/networks/ip-services?networkId=${network.id}`,
        {
          name: `${name}-ssh`,
          type: 'SERVICE_DESTINATION',
          routes: [{ value: `${managementIp}/32` }],
          config: { serviceTypes: ['SSH'] },
        }
      )

      const accessGroupId = env.get('CLOUDCONNEXA_ACCESS_GROUP_ID')
      if (accessGroupId) {
        await this.request('POST', `/api/v1/access-groups/${accessGroupId}/destination`, {
          type: 'NETWORK_SERVICE',
          parent: network.id,
          allCovered: true,
        })
      }

      return {
        networkId: network.id,
        connectorId: network.connectors[0].id,
        ipServiceId: ipService.id,
      }
    } catch (err) {
      if (!onNetworkCreated) await this.deleteNetwork(network.id)
      throw err
    }
  }

  async ownsGatewayResources(managementIp: string, registered: GatewayVpnResources) {
    return (await this.findExistingGatewayResources(managementIp, registered)) !== null
  }

  private async findExistingGatewayResources(
    managementIp: string,
    registered?: GatewayVpnResources
  ): Promise<GatewayVpnResources | null> {
    const route = `${managementIp}/32`
    const pageSize = 100

    // CloudConnexa pagination is zero-based (`page: 0` is the first page).
    for (let page = 0; page < 100; page += 1) {
      const response = await this.request<{
        content?: ExistingIpService[]
        totalElements?: number
        totalPages?: number
        page?: number
        size?: number
      }>('GET', `/api/v1/networks/ip-services?page=${page}&size=${pageSize}`)
      const items = response.content ?? []

      for (const item of items) {
        const hasRoute = item.routes?.some(
          (entry) => entry.subnet === route || entry.value === route
        )
        if (item.type !== 'SERVICE_DESTINATION' || !item.id || !hasRoute) continue

        const networkId = item.networkItemId
        if (!networkId) continue
        if (
          registered &&
          (registered.networkId !== networkId || registered.ipServiceId !== item.id)
        )
          continue
        const network = await this.request<{ connectors?: Array<{ id?: string }> }>(
          'GET',
          `/api/v1/networks/${networkId}`
        )
        const connectorId = registered
          ? network.connectors?.find(({ id }) => id === registered.connectorId)?.id
          : network.connectors?.[0]?.id
        if (!connectorId) continue

        return { networkId, connectorId, ipServiceId: item.id }
      }

      if (items.length < pageSize || response.totalPages === page) {
        break
      }
    }

    return null
  }

  /** Returns the .ovpn profile content for the connector. */
  async getConnectorProfile(connectorId: string): Promise<string> {
    return this.request<string>(
      'POST',
      `/api/v1/networks/connectors/${connectorId}/profile`,
      undefined,
      true
    )
  }

  /** Deletes the Network (and its connectors / IP services). */
  async deleteNetwork(networkId: string): Promise<void> {
    await this.request('DELETE', `/api/v1/networks/${networkId}`)
  }

  /**
   * Updates the routes of an existing IP service.
   * Cloud Connexa expects an array of route objects with a `value` field.
   * This method replaces the current routes with the provided list.
   */
  async updateIpServiceRoutes(ipServiceId: string, routes: string[]): Promise<void> {
    const body = {
      routes: routes.map((r) => ({ value: r })),
    }
    await this.request('PATCH', `/api/v1/networks/ip-services/${ipServiceId}`, body)
  }
}
