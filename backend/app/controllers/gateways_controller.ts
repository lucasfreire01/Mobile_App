import GatewayEnrollmentService from '#services/gateway_enrollment_service'
import Gateway from '#models/gateway'
import GatewayNetworkOperation from '#models/gateway_network_operation'
import db from '@adonisjs/lucid/services/db'
import GatewayProvisioningService from '#services/gateway_provisioning_service'
import {
  createGatewayValidator,
  attachGatewayValidator,
  completeGatewayEnrollmentValidator,
  gatewayEnrollmentCodeValidator,
  updateGatewayValidator,
  normalizeGatewayListQuery,
  normalizeGatewayPagination,
  parseGatewayId,
  isGatewayDiscoveryIdentity,
  rejectGatewayHostKeyUpdate,
} from '#validators/gateway'
import type { HttpContext } from '@adonisjs/core/http'
import GatewayVpnProfileService from '#services/gateway_vpn_profile_service'

function gatewayResponse(gateway: Gateway) {
  return {
    id: gateway.id,
    name: gateway.name,
    gatewayEui: gateway.gatewayEui,
    location: gateway.location,
    managementIpAddress: gateway.managementIpAddress,
    wanIpAddress: gateway.wanIpAddress,
    status: gateway.status,
    lastSeenAt: gateway.lastSeenAt,
    createdAt: gateway.createdAt,
    updatedAt: gateway.updatedAt,
  }
}

export default class GatewaysController {
  async renewEnrollment({ auth, params, response }: HttpContext) {
    auth.getUserOrFail()
    const gatewayId = parseGatewayId(params.id)
    if (gatewayId === null) return response.badRequest({ message: 'Invalid gateway id' })
    response.header('Cache-Control', 'no-store')
    return response.ok(await new GatewayProvisioningService().renewEnrollment(gatewayId))
  }
  async discover({ response }: HttpContext) {
    const found: Array<{ ip: string; mac: string; model: string; serial: string }> = []
    await Promise.all(Array.from({ length: 254 }, (_, i) => `10.42.0.${i + 1}`).map(async (ip) => {
      try {
        const result = await fetch(`http://${ip}/cgi-bin/saganexus_enroll.cgi?identity=1`, { redirect: 'manual', signal: AbortSignal.timeout(900) })
        if (!result.ok) return
        const identity = await result.json() as Record<string, unknown>
        if (isGatewayDiscoveryIdentity(identity)) {
          found.push({ ip, mac: identity.mac, model: identity.model, serial: typeof identity.serial === 'string' ? identity.serial : '' })
        }
      } catch {}
    }))
    return response.ok({ gateways: found })
  }
  /**
   * Display a list of resource
   */
  async index({ request, response }: HttpContext) {
    const { page, limit, q, status } = normalizeGatewayListQuery(
      request.input('page'), request.input('limit'), request.input('q'), request.input('status')
    )
    const query = Gateway.query().orderBy('id', 'asc')

    if (status !== 'all') query.where('status', status)
    if (q) {
      const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`
      query.where((searchQuery) => {
        searchQuery
          .whereILike('name', pattern)
          .orWhereILike('management_ip_address', pattern)
          .orWhereILike('wan_ip_address', pattern)
      })
    }

    const [gateways, summary] = await Promise.all([
      query.paginate(page, limit),
      db
        .from('gateways')
        .select(
          db.raw(
            "count(*)::int as total, count(*) filter (where status = 'online')::int as online, count(*) filter (where status = 'offline')::int as offline"
          )
        )
        .first(),
    ])
    gateways
      .baseUrl('/api/v1/gateways')
      .queryString({ limit, ...(q ? { q } : {}), ...(status !== 'all' ? { status } : {}) })

    return response.ok({
      message: 'gateway_list',
      gatewaysList: gateways.all().map(gatewayResponse),
      meta: gateways.getMeta(),
      summary,
    })
  }

  /**
   * Display form to create a new record
   */
  async attach({ request, response }: HttpContext) {
    const payload = await request.validateUsing(attachGatewayValidator)
    const gateway = await new GatewayProvisioningService().attach(payload)
    return response.created({ message: 'gateway attached', gateway: gatewayResponse(gateway) })
  }

  async store({ request, response }: HttpContext) {
    const payload = await request.validateUsing(createGatewayValidator)
    const { gateway, enrollmentCode } =
      await new GatewayProvisioningService().createWithEnrollmentCode(payload)
    response.header('Cache-Control', 'no-store')
    return response.created({ message: 'gateway created', gateway: gatewayResponse(gateway), enrollmentCode })
  }

  /** Bootstrap agents redeem the temporary code and pull their VPN configuration. */
  async enroll({ request, response }: HttpContext) {
    const { code } = await request.validateUsing(gatewayEnrollmentCodeValidator)
    const enrollment = await new GatewayEnrollmentService().enroll(code)
    response.header('Cache-Control', 'no-store')
    return response.ok(enrollment)
  }

  /** The agent acknowledges only after saving and activating the downloaded profile. */
  async completeEnrollment({ request, response }: HttpContext) {
    const { code, sshHostKeyFingerprint } = await request.validateUsing(
      completeGatewayEnrollmentValidator
    )
    await new GatewayEnrollmentService().complete(code, sshHostKeyFingerprint)
    return response.noContent()
  }

  /**
   * Returns the .ovpn profile of the gateway's connector
   */
  async vpnProfile({ params, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)

    const { content, format } = await new GatewayVpnProfileService().get(gateway)
    response.header('Content-Type', format.contentType)
    response.header(
      'Content-Disposition',
      `attachment; filename="gateway-${gateway.id}.${format.extension}"`
    )
    response.header('Cache-Control', 'no-store')
    return response.send(content)
  }
  async show({ params, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)

    return response.ok({
      gateway: gatewayResponse(gateway),
    })
  }

  async networkOperations({ params, request, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)
    const { page, limit } = normalizeGatewayPagination(request.input('page'), request.input('limit'))
    const operations = await GatewayNetworkOperation.query()
      .where('gateway_id', gateway.id)
      .orderBy('created_at', 'desc')
      .paginate(page, limit)

    operations.baseUrl(`/api/v1/gateways/${gateway.id}/network-operations`).queryString({ limit })

    return response.ok({
      operations: operations.all().map((operation) => ({
        id: operation.id,
        gatewayId: operation.gatewayId,
        action: operation.action,
        status: operation.status,
        attempts: operation.attempts,
        errorCode: operation.errorCode,
        errorMessage: operation.errorCode ? 'Não foi possível concluir a operação. Consulte o código de erro ou contate o suporte.' : null,
        requestedByEmail: operation.requestedByEmail,
        availableAt: operation.availableAt,
        startedAt: operation.startedAt,
        finishedAt: operation.finishedAt,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
      })),
      meta: operations.getMeta(),
    })
  }

  async edit() {}

  /**
   * Handle form submission for the edit action
   */
  async update({ params, request, response }: HttpContext) {
    rejectGatewayHostKeyUpdate(request.input('sshHostKeyFingerprint'))
    const payload = await request.validateUsing(updateGatewayValidator)
    const gatewayUpdate = await new GatewayProvisioningService().update(params.id, payload)

    return response.ok({
      message: 'Gateway updated',
      gateway: gatewayResponse(gatewayUpdate),
    })
  }

  /**
   * Delete record
   */
  async destroy({ params, response }: HttpContext) {
    await new GatewayProvisioningService().destroy(params.id)

    return response.noContent()
  }
}
