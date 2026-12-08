import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseGatewayNetworkConfigPayload } from '../../app/validators/gateway_ethernet_config.ts'
const valid = { mode: 'dhcp', dhcpFallbackEnabled: false, staticIpAddress: null, staticPrefixLength: null, staticGateway: null, primaryDns: null, secondaryDns: null }
test('persisted network payload accepts object and JSON without modifying values', () => {
  assert.deepEqual(parseGatewayNetworkConfigPayload(valid), valid)
  assert.deepEqual(parseGatewayNetworkConfigPayload(JSON.stringify(valid)), valid)
})
test('persisted payload rejects malformed data and unexpected field types', () => {
  for (const value of [null, 'bad json', [], {}, { ...valid, mode: 'other' }, { ...valid, dhcpFallbackEnabled: 'false' }, { ...valid, staticPrefixLength: '24' }]) {
    assert.equal(parseGatewayNetworkConfigPayload(value), null)
  }
})
