import { Exception } from '@adonisjs/core/exceptions'

function invalidConnections() {
  return new Exception('AWS returned an invalid Client VPN connection response.', {
    status: 502,
    code: 'E_AWS_CLIENT_VPN_RESPONSE_INVALID',
  })
}

export function resolveAwsClientVpnSession(result: unknown, endpointId: string, connectorId: string): string | null {
  if (!result || typeof result !== 'object' || !('Connections' in result) ||
      !Array.isArray(result.Connections) || ('NextToken' in result && result.NextToken != null)) {
    throw invalidConnections()
  }

  const matches: string[] = []
  for (const value of result.Connections as unknown[]) {
    if (!value || typeof value !== 'object') throw invalidConnections()
    const session = value as Record<string, unknown>
    if (session.ClientVpnEndpointId !== endpointId || typeof session.Status !== 'string') {
      throw invalidConnections()
    }
    if (session.Status !== 'active' || session.CommonName !== connectorId) continue
    if (typeof session.ClientIp !== 'string') throw invalidConnections()
    matches.push(session.ClientIp)
  }
  if (matches.length > 1) {
    throw new Exception('AWS reported multiple active VPN sessions for this gateway identity.', {
      status: 503,
      code: 'E_AWS_CLIENT_VPN_SESSION_AMBIGUOUS',
    })
  }
  return matches[0] ?? null
}
