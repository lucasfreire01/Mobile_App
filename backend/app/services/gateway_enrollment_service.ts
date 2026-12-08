import Gateway from '#models/gateway'
import { gatewayVpnResources, requireVpnProfile, resolveVpnProvider } from '#services/vpn/registry'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { Exception } from '@adonisjs/core/exceptions'
import { createHash, randomUUID } from 'node:crypto'
import { gatewayPairingKey, lockGatewayForPairing, saveGatewayPairing } from '#services/gateway_provisioning_service'

const PROFILE_ENROLLMENT_TTL_MS = 15 * 60 * 1000

async function getActiveEnrollment(trx: TransactionClientContract, tokenHash: string) {
  const enrollment = await trx
    .from('gateway_enrollments')
    .where('token_hash', tokenHash)
    .whereNull('claimed_at')
    .where('expires_at', '>', new Date())
    .first()
  if (!enrollment) {
    throw new Exception('Enrollment code is invalid, expired, or already used.', {
      status: 404,
      code: 'E_GATEWAY_ENROLLMENT_CODE_INVALID',
    })
  }
  return enrollment
}
export default class GatewayEnrollmentService {
  async enroll(code: string) {
    const tokenHash = createHash('sha256').update(code).digest('hex')
    const attempt = await db.transaction(async (trx) => {
      const enrollment = await getActiveEnrollment(trx, tokenHash)
      const gatewayId = enrollment.gateway_id as number
      const previous = await lockGatewayForPairing(trx, gatewayId, true)
      await getActiveEnrollment(trx, tokenHash)
      const owner = previous?.payload.replace(/:(approved|ready)$/, '') ?? 'direct'
      const payload = `${owner}:fetching:${randomUUID()}`
      const expiresAt = new Date(Date.now() + PROFILE_ENROLLMENT_TTL_MS)
      await saveGatewayPairing(trx, gatewayId, payload, expiresAt)
      return { gatewayId, owner, payload, previous }
    })
    const currentAttempt = (client: TransactionClientContract | typeof db = db) =>
      client
        .from('saganexus_shared_cache')
        .where({ key: gatewayPairingKey(attempt.gatewayId), payload: attempt.payload })
        .where('expires_at', '>', new Date())

    try {
      const gateway = await Gateway.findOrFail(attempt.gatewayId)
      const connectorId = gatewayVpnResources(gateway).connectorId
      if (!connectorId) {
        throw new Exception('Gateway has no VPN connector', {
          status: 404,
          code: 'E_GATEWAY_NO_CONNECTOR',
        })
      }
      const provider = await resolveVpnProvider(gateway.vpnProvider)
      const profile = await requireVpnProfile(provider, 'openvpn')(connectorId, 'openvpn')
      if (!profile || profile.format !== 'openvpn' || typeof profile.content !== 'string') {
        throw new Exception('VPN provider returned an unsupported profile.', {
          status: 502,
          code: 'E_VPN_PROFILE_INVALID',
        })
      }
      const ready = await db.transaction(async (trx) => {
        await trx.from('gateways').where('id', attempt.gatewayId).forUpdate().firstOrFail()
        await getActiveEnrollment(trx, tokenHash)
        return currentAttempt(trx).update({ payload: `${attempt.owner}:ready` }, ['key'])
      })
      if (!ready.length) {
        throw new Exception('A tentativa de conexão expirou. Tente novamente.', {
          status: 409,
          code: 'E_GATEWAY_CONNECTION_EXPIRED',
        })
      }

      return {
        gateway: { id: gateway.id, managementIpAddress: gateway.managementIpAddress },
        vpn: {
          provider: gateway.vpnProvider,
          format: profile.format,
          contentBase64: Buffer.from(profile.content, 'utf8').toString('base64'),
        },
      }
    } catch (error) {
      if (!(error instanceof Exception && error.code === 'E_GATEWAY_ENROLLMENT_CODE_INVALID')) {
        await currentAttempt()
          .update({
            payload: attempt.previous?.payload ?? attempt.payload,
            expires_at: attempt.previous?.expires_at ?? new Date(),
          })
          .catch(() => undefined)
      }
      throw error
    }
  }

  async complete(code: string, sshHostKeyFingerprint: string) {
    const tokenHash = createHash('sha256').update(code).digest('hex')
    await db.transaction(async (trx) => {
      const candidate = await getActiveEnrollment(trx, tokenHash)
      const gateway = await trx
        .from('gateways')
        .where('id', candidate.gateway_id)
        .forUpdate()
        .firstOrFail()
      const enrollment = await getActiveEnrollment(trx, tokenHash)
      const existingFingerprint = gateway.ssh_host_key_fingerprint?.replace(/=+$/, '')
      if (existingFingerprint && existingFingerprint !== sshHostKeyFingerprint) {
        throw new Exception('Enrollment cannot replace a registered SSH host key.', {
          status: 409,
          code: 'E_GATEWAY_SSH_HOST_KEY_MISMATCH',
        })
      }

      await trx.from('gateways').where('id', gateway.id).update({
        ssh_host_key_fingerprint: sshHostKeyFingerprint,
        updated_at: new Date(),
      })
      await trx.from('gateway_enrollments').where('id', enrollment.id).update({
        claimed_at: new Date(),
        updated_at: new Date(),
      })
    })

  }
}
