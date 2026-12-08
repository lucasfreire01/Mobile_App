import Gateway from '#models/gateway'
import GatewayEthernetConfig from '#models/gateway_ethernet_config'
import { updateGatewayEthernetConfValidator } from '#validators/gateway_ethernet_config'
import type { HttpContext } from '@adonisjs/core/http'
import GatewayEthernetService from '#services/gateway_ethernet_service'
import GatewayNetworkOperationQueueService from '#services/gateway_network_operation_quere_service'

export default class GatewayEthernetsController {
  async index({ params, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.gateway_id)
    const ethernetConfigs = await GatewayEthernetConfig.query().where('gateway_id', gateway.id)

    return response.ok({ ethernetConfigs })
  }

  async store({ params, request, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.gateway_id)
    const payload = await request.validateUsing(updateGatewayEthernetConfValidator)
    const ethernetConfig = await new GatewayEthernetService().create(gateway.id, payload)
    if (!ethernetConfig) {
      return response.status(500).send({ message: 'Ethernet configuration already exists' })
    }

    return response.created({
      message: 'Ethernet configuration saved',
      ethernetConfig,
    })
  }

  async show({ params, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.gateway_id)
    const ethernetConfig = await GatewayEthernetConfig.query()
      .where('gateway_id', gateway.id)
      .where('id', params.id)
      .firstOrFail()

    return response.ok({ ethernetConfig })
  }

  async hostname({ params, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)
    const hostname = await new GatewayEthernetService().getHostname(gateway)
    return response.ok({ hostname })
  }

  async device({ params, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)
    const config = await new GatewayEthernetService().getDeviceConfig(gateway)

    return response.ok({ config })
  }

  async apply({ params, response, auth }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.id)
    const user = auth.getUserOrFail()

    const operation = await new GatewayNetworkOperationQueueService().enqueue(gateway, user)
    if (!operation) {
      return response.conflict({ message: 'Gateway already has a network operation in progress.' })
    }

    return response.accepted({
      message: 'Ethernet configuration queued.',
      operation: { id: operation.id, gatewayId: operation.gatewayId, action: operation.action, status: operation.status, attempts: operation.attempts, errorCode: operation.errorCode, errorMessage: null, createdAt: operation.createdAt },
    })
  }

  async update({ params, request, response }: HttpContext) {
    const gateway = await Gateway.findOrFail(params.gateway_id)
    const ethernetConfig = await GatewayEthernetConfig.query()
      .where('gateway_id', gateway.id)
      .where('id', params.id)
      .firstOrFail()
    const payload = await request.validateUsing(updateGatewayEthernetConfValidator)

    ethernetConfig.merge(payload)
    await ethernetConfig.save()

    return response.ok({
      message: 'Ethernet configuration saved',
      ethernetConfig,
    })
  }
}
