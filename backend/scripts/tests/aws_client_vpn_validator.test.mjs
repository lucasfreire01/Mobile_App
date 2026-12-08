import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveAwsClientVpnSession as resolve } from '../../app/validators/aws_client_vpn.ts'
const endpoint = 'cvpn-endpoint-123'
const connector = 'gateway'
const session = { ClientVpnEndpointId: endpoint, CommonName: connector, ClientIp: '10.42.0.20', Status: 'active' }
const lookup = (result) => resolve(result, endpoint, connector)
test('AWS session parser matches only a single active identity', () => {
  assert.equal(lookup({ Connections: [session, { ...session, Status: 'terminated' }, { ...session, CommonName: 'other' }] }), session.ClientIp)
  assert.equal(lookup({ Connections: [] }), null)
  assert.throws(() => lookup({ Connections: [session, session] }), { code: 'E_AWS_CLIENT_VPN_SESSION_AMBIGUOUS' })
})
test('AWS session parser rejects malformed, partial and foreign endpoint responses', () => {
  for (const result of [null, {}, { Connections: [null] }, { Connections: [session], NextToken: 'next' }, { Connections: [{ ...session, ClientIp: null }] }, { Connections: [{ ...session, ClientVpnEndpointId: 'other' }] }]) {
    assert.throws(() => lookup(result), { code: 'E_AWS_CLIENT_VPN_RESPONSE_INVALID' })
  }
})
