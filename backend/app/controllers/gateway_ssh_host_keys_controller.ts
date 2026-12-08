import Gateway from '#models/gateway'
import GatewaySshHostKeyRotation from '#models/gateway_ssh_host_key_rotation'
import { rotateGatewaySshHostKeyValidator, normalizeGatewayPagination } from '#validators/gateway'
import GatewayProvisioningService from '#services/gateway_provisioning_service'
import type { HttpContext } from '@adonisjs/core/http'


export default class GatewaySshHostKeysController {
  async index({ params, request, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)
    const { page, limit } = normalizeGatewayPagination(request.input('page'), request.input('limit'))
    const rotations = await GatewaySshHostKeyRotation.query()
      .where('gateway_id', gateway.id)
      .orderBy('created_at', 'desc')
      .paginate(page, limit)

    rotations
      .baseUrl(`/api/v1/gateways/${gateway.id}/ssh-host-key/rotations`)
      .queryString({ limit })

    return response.ok({
      rotations: rotations.all().map((rotation) => ({ id: rotation.id, reason: rotation.reason, createdAt: rotation.createdAt })),
      meta: rotations.getMeta(),
    })
  }

  async rotate({ auth, params, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const payload = await request.validateUsing(rotateGatewaySshHostKeyValidator)

    const rotation = await new GatewayProvisioningService().rotateSshHostKey(params.id, payload, user)

    return response.ok({
      message: 'Gateway SSH host key fingerprint rotated.',
      rotation: { id: rotation.id, reason: rotation.reason, createdAt: rotation.createdAt },
    })
  }
}
