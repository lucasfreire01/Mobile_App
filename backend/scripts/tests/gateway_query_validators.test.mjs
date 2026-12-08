import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeGatewayListQuery, normalizeGatewayPagination, parseGatewayId, rejectGatewayHostKeyUpdate } from '../../app/validators/gateway.ts'

test('gateway pagination preserves defaults, integer requirements and limits', () => {
  assert.deepEqual(normalizeGatewayPagination(undefined, undefined), { page: 1, limit: 20 })
  assert.deepEqual(normalizeGatewayPagination('2', '30'), { page: 2, limit: 30 })
  assert.deepEqual(normalizeGatewayPagination('10001', '101'), { page: 10000, limit: 100 })
  for (const invalid of ['bad', -1, 0, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(normalizeGatewayPagination(invalid, invalid), { page: 1, limit: 20 })
    assert.equal(parseGatewayId(invalid), null)
  }
  assert.equal(parseGatewayId('90'), 90)
})

test('gateway filters normalize text and only accept known statuses', () => {
  assert.deepEqual(normalizeGatewayListQuery(1, 20, '  Teste  ', 'online'), { page: 1, limit: 20, q: 'Teste', status: 'online' })
  assert.equal(normalizeGatewayListQuery(1, 20, 'x'.repeat(201), 'offline').q.length, 200)
  assert.deepEqual(normalizeGatewayListQuery(1, 20, {}, 'invalid'), { page: 1, limit: 20, q: '', status: 'all' })
})

test('ordinary updates cannot replace SSH host keys even with null or empty values', () => {
  assert.doesNotThrow(() => rejectGatewayHostKeyUpdate(undefined))
  for (const value of [null, '', 'SHA256:example', false]) {
    assert.throws(() => rejectGatewayHostKeyUpdate(value), { code: 'E_GATEWAY_SSH_HOST_KEY_ROTATION_REQUIRED', status: 403 })
  }
})
