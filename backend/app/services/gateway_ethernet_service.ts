import type Gateway from '#models/gateway'
import GatewayEthernetConfig from '#models/gateway_ethernet_config'
import GatewaySshService from '#services/gateway_ssh_service'
import GatewayAdvisoryLockService from '#services/gateway_advisory_lock_service'
import type { updateGatewayEthernetConfValidator } from '#validators/gateway_ethernet_config'

type EthernetPayload = Awaited<ReturnType<typeof updateGatewayEthernetConfValidator.validate>>

export default class GatewayEthernetService {
  async create(gatewayId: number, payload: EthernetPayload) {
    const existingConfig = await GatewayEthernetConfig.query()
      .where('gateway_id', gatewayId)
      .first()

    if (existingConfig) {
      return null
    }

    return GatewayEthernetConfig.create({
      gatewayId: gatewayId,
      ...payload,
    })
  }

  async getHostname(gateway: Gateway) {
    return new GatewayAdvisoryLockService().run(gateway.id, () =>
      new GatewaySshService().getHostname(gateway)
    )
  }

  async getDeviceConfig(gateway: Gateway) {
    return new GatewayAdvisoryLockService().run(gateway.id, () =>
      new GatewaySshService().getEthernetConfig(gateway)
    )
  }
}
