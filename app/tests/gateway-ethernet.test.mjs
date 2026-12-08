import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEmptyEthernetDraft, toEthernetDraft, buildEthernetPayload } from '../src/lib/gateway-ethernet.ts'
test('default DHCP keeps the original optional payload fields', () => {
  assert.deepEqual(buildEthernetPayload(createEmptyEthernetDraft()), { mode: 'dhcp', dhcpFallbackEnabled: false, staticPrefixLength: 24, secondaryDns: null })
})
test('static and DHCP fallback require complete profile and integer prefix', () => {
  for (const mode of ['static', 'dhcp']) {
    const draft = { ...createEmptyEthernetDraft(), mode, dhcpFallbackEnabled: mode === 'dhcp' }
    assert.throws(() => buildEthernetPayload(draft), /Informe IP/)
    Object.assign(draft, { staticIpAddress: '10.42.0.2', staticGateway: '10.42.0.1', primaryDns: '1.1.1.1' })
    assert.equal(buildEthernetPayload(draft).staticIpAddress, '10.42.0.2')
    for (const prefix of ['0','33','24.5','invalid']) {
      assert.throws(() => buildEthernetPayload({ ...draft, staticPrefixLength: prefix }), /Informe IP/)
    }
  }
})
test('saved null fields become editable empty strings', () => {
  const config = { id: 1, mode: 'dhcp', dhcpFallbackEnabled: false, staticIpAddress: null, staticPrefixLength: null, staticGateway: null, primaryDns: null, secondaryDns: null }
  assert.equal(toEthernetDraft(config).staticPrefixLength, '')
  assert.equal(toEthernetDraft(config).staticIpAddress, '')
})
