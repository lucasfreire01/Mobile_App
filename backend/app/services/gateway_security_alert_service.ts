import { Exception } from '@adonisjs/core/exceptions'
import { DateTime } from 'luxon'
import type GatewayNetworkOperation from '#models/gateway_network_operation'
import GatewaySecurityAlert from '#models/gateway_security_alert'

export const SSH_HOST_KEY_MISMATCH_ALERT = 'ssh_host_key_mismatch'

export default class GatewaySecurityAlertService {
  async openSshHostKeyMismatch(operation: GatewayNetworkOperation) {
    const existing = await GatewaySecurityAlert.query().where('operation_id', operation.id).first()

    if (existing) {
      return existing
    }

    return GatewaySecurityAlert.create({
      gatewayId: operation.gatewayId,
      operationId: operation.id,
      type: SSH_HOST_KEY_MISMATCH_ALERT,
      status: 'open',
      message: 'Gateway SSH host key does not match the pinned fingerprint.',
    })
  }

  async acknowledge(gatewayId: number | string, alertId: number | string, user: { id: number; email: string }) {
    const alert = await GatewaySecurityAlert.query()
      .where('gateway_id', gatewayId)
      .where('id', alertId)
      .firstOrFail()

    if (alert.status !== 'open') {
      throw new Exception('Gateway security alert is already acknowledged.', {
        status: 409,
        code: 'E_GATEWAY_SECURITY_ALERT_ALREADY_ACKNOWLEDGED',
      })
    }

    alert.status = 'acknowledged'
    alert.acknowledgedByUserId = user.id
    alert.acknowledgedByEmail = user.email
    alert.acknowledgedAt = DateTime.now()
    await alert.save()

    return alert
  }

}
