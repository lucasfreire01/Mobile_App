import vine from '@vinejs/vine'

const ethernetConfigSchema = vine
  .object({
    mode: vine.enum(['dhcp', 'static'] as const),
    dhcpFallbackEnabled: vine.boolean().optional(),
    secondaryDns: vine.string().ipAddress().nullable().optional(),
  })
  .merge(
    vine.group([
      vine.group.if((value) => value.mode === 'static' || value.dhcpFallbackEnabled === true, {
        staticIpAddress: vine.string().ipAddress(4),
        staticPrefixLength: vine.number().min(1).max(32).withoutDecimals(),
        staticGateway: vine.string().ipAddress(4),
        primaryDns: vine.string().ipAddress(),
      }),
      vine.group.else({
        staticIpAddress: vine.string().ipAddress(4).optional(),
        staticPrefixLength: vine.number().min(1).max(32).withoutDecimals().optional(),
        staticGateway: vine.string().ipAddress(4).optional(),
        primaryDns: vine.string().ipAddress().optional(),
      }),
    ])
  )

export const updateGatewayEthernetConfValidator = vine.create(ethernetConfigSchema)

export type GatewayNetworkConfigPayload = {
  mode: 'dhcp' | 'static'
  dhcpFallbackEnabled: boolean
  staticIpAddress: string | null
  staticPrefixLength: number | null
  staticGateway: string | null
  primaryDns: string | null
  secondaryDns: string | null
}

export function parseGatewayNetworkConfigPayload(payload: unknown): GatewayNetworkConfigPayload | null {
  let value: unknown = payload

  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }

  if (!value || typeof value !== 'object') {
    return null
  }

  const config = value as Record<string, unknown>

  if (
    (config.mode !== 'dhcp' && config.mode !== 'static') ||
    typeof config.dhcpFallbackEnabled !== 'boolean' ||
    (typeof config.staticIpAddress !== 'string' && config.staticIpAddress !== null) ||
    (typeof config.staticPrefixLength !== 'number' && config.staticPrefixLength !== null) ||
    (typeof config.staticGateway !== 'string' && config.staticGateway !== null) ||
    (typeof config.primaryDns !== 'string' && config.primaryDns !== null) ||
    (typeof config.secondaryDns !== 'string' && config.secondaryDns !== null)
  ) {
    return null
  }

  return config as GatewayNetworkConfigPayload
}
