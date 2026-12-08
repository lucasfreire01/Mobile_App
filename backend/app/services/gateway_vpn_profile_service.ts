import type Gateway from '#models/gateway'
import { gatewayVpnResources, requireVpnProfile, resolveVpnProvider } from '#services/vpn/registry'
import { Exception } from '@adonisjs/core/exceptions'
import SharedCacheService from '#services/shared_cache_service'

const VPN_PROFILE_CACHE_TTL_MS = 30_000

type VpnProfile = { format: 'openvpn' | 'wireguard'; content: string }
const vpnProfileInflight = new Map<string, Promise<VpnProfile>>()

export default class GatewayVpnProfileService {
  async get(gateway: Gateway) {
    const connectorId = gatewayVpnResources(gateway).connectorId
    if (!connectorId) {
      throw new Exception('Gateway has no VPN connector', {
        status: 404,
        code: 'E_GATEWAY_NO_CONNECTOR',
      })
    }

    const provider = await resolveVpnProvider(gateway.vpnProvider)
    const getProfile = requireVpnProfile(provider)
    const formats = {
      openvpn: { extension: 'ovpn', contentType: 'application/x-openvpn-profile' },
      wireguard: { extension: 'conf', contentType: 'text/plain' },
    }
    const allowsFormat = (format: VpnProfile['format']) =>
      Object.hasOwn(formats, format) && (provider.profileFormats?.includes(format) ?? true)
    const cacheKey = `vpn-profile:${gateway.vpnProvider}:${gateway.id}:${connectorId}`
    const sharedCache = new SharedCacheService()
    let profile = await sharedCache.get<VpnProfile>(cacheKey)
    if (!profile) {
      const pending = vpnProfileInflight.get(cacheKey)
      const request = pending ?? (async () => {
        const result = await getProfile(connectorId)
        if (!result || typeof result.content !== 'string' || !allowsFormat(result.format)) {
          throw new Exception('VPN provider returned an unsupported profile.', {
            status: 502,
            code: 'E_VPN_PROFILE_INVALID',
          })
        }
        const value: VpnProfile = { format: result.format as VpnProfile['format'], content: result.content }
        await sharedCache.put(cacheKey, value, VPN_PROFILE_CACHE_TTL_MS)
        return value
      })()
      vpnProfileInflight.set(cacheKey, request)
      try {
        profile = await request
      } finally {
        vpnProfileInflight.delete(cacheKey)
      }
    }

    const format = profile && allowsFormat(profile.format) ? formats[profile.format] : undefined
    if (!format || typeof profile.content !== 'string') {
      throw new Exception('VPN provider returned an unsupported profile.', {
        status: 502,
        code: 'E_VPN_PROFILE_INVALID',
      })
    }
    return { content: profile.content, format }
  }
}
