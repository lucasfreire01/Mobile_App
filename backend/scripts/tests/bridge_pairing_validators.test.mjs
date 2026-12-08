import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBridgeSessionValidator, registerBridgeValidator, signedBridgeActivationValidator, bridgeTokenValidator, hasBridgeRegistrationFields, hasSignedBridgeActivation, bridgeAuthorizationToken } from '../../app/validators/bridge_pairing.ts'
const bridgeId = '12345678-1234-4234-8234-123456789abc'
test('bridge session validates UUID and MAC addresses', async () => {
  const valid = { bridgeId, gatewayMacs: ['00:16:16:00:00:01'] }
  assert.deepEqual(await createBridgeSessionValidator.validate(valid), valid)
  for (const input of [{ ...valid, bridgeId: 'bad' }, { ...valid, gatewayMacs: [] }, { ...valid, gatewayMacs: ['invalid'] }]) {
    await assert.rejects(() => createBridgeSessionValidator.validate(input))
  }
})
test('partial registration and invalid signed activation cannot bypass validation', async () => {
  assert.equal(hasBridgeRegistrationFields({}), false)
  assert.equal(hasBridgeRegistrationFields({ bridgeId }), true)
  await assert.rejects(() => registerBridgeValidator.validate({ bridgeId }))
  assert.equal(hasSignedBridgeActivation({ proof: null }), true)
  await assert.rejects(() => signedBridgeActivationValidator.validate({ bridgeToken: 'A'.repeat(43), proof: null }))
})
test('authorization token keeps existing bearer parsing and length checks', async () => {
  const token = 'A'.repeat(43)
  assert.deepEqual(await bridgeTokenValidator.validate({ token: bridgeAuthorizationToken('Bearer ' + token) }), { token })
  await assert.rejects(() => bridgeTokenValidator.validate({ token: bridgeAuthorizationToken('Bearer invalid') }))
})
