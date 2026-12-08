import { normalizeGatewayPagination } from '#validators/gateway'
import Gateway from '#models/gateway'
import GatewaySecurityAlert from '#models/gateway_security_alert'
import GatewaySecurityAlertService from '#services/gateway_security_alert_service'
import type { HttpContext } from '@adonisjs/core/http'


function alertResponse(alert: GatewaySecurityAlert) {
  return { id: alert.id, type: alert.type, status: alert.status, message: alert.message, createdAt: alert.createdAt, acknowledgedAt: alert.acknowledgedAt }
}

export default class GatewaySecurityAlertsController {
  async index({ params, request, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)
    const { page, limit } = normalizeGatewayPagination(request.input('page'), request.input('limit'))
    const alerts = await GatewaySecurityAlert.query()
      .where('gateway_id', gateway.id)
      .orderBy('created_at', 'desc')
      .paginate(page, limit)

    alerts.baseUrl(`/api/v1/gateways/${gateway.id}/security-alerts`).queryString({ limit })

    return response.ok({ alerts: alerts.all().map(alertResponse), meta: alerts.getMeta() })
  }

  async acknowledge({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const alert = await new GatewaySecurityAlertService().acknowledge(params.id, params.alertId, user)

    return response.ok({ message: 'Gateway security alert acknowledged.', alert: alertResponse(alert) })
  }
}
