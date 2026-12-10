import { args, BaseCommand } from '@adonisjs/core/ace'
import Gateway from '#models/gateway'
import CloudConnexaService from '#services/cloud_connexa_service'
import GatewaySshTransport from '#services/gateway_ssh_transport'
import { gatewayVpnResources } from '#services/vpn/registry'

export default class CloudConnexaVerifyGateway extends BaseCommand {
  static commandName = 'cloudconnexa:verify-gateway'
  static description = 'Verify a registered gateway in the current CloudConnexa account'
  static options = { startApp: true }

  @args.string({ description: 'Gateway ID to verify' })
  declare gatewayId: string

  async run() {
    const id = Number(this.gatewayId)
    if (!/^[1-9]\d*$/.test(this.gatewayId) || !Number.isSafeInteger(id)) {
      this.logger.error('Specify a valid gateway ID.')
      this.exitCode = 1
      return
    }

    let stage = 'gateway lookup'
    try {
      const gateway = await Gateway.query()
        .where('id', id)
        .where('vpn_provider', 'cloudconnexa')
        .firstOrFail()
      const { networkId, connectorId, routeId } = gatewayVpnResources(gateway)
      stage = 'CloudConnexa resource verification'
      if (
        !gateway.managementIpAddress ||
        !networkId ||
        !connectorId ||
        !routeId ||
        !(await new CloudConnexaService().ownsGatewayResources(gateway.managementIpAddress, {
          networkId,
          connectorId,
          ipServiceId: routeId,
        }))
      ) {
        this.logger.error(
          `Gateway ${id}: could not confirm the registered resources in the current account.`
        )
        this.exitCode = 1
        return
      }

      stage = 'authenticated SSH'
      const client = await new GatewaySshTransport().connect(gateway, AbortSignal.timeout(15_000))
      client.destroy()
      this.logger.success(
        `Gateway ${id}: registered resources and pinned SSH authentication verified.`
      )
    } catch {
      this.logger.error(`Gateway ${id}: verification failed during ${stage}.`)
      this.exitCode = 1
    }
  }
}
