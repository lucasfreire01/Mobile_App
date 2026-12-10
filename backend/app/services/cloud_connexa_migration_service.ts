import db from '@adonisjs/lucid/services/db'
import Gateway from '#models/gateway'
import CloudConnexaService from '#services/cloud_connexa_service'
import { gatewayVpnResources } from '#services/vpn/registry'

export type CloudConnexaMigrationResult = {
  status: 'skipped' | 'completed' | 'failed' | 'cleanup_pending' | 'reconciliation_required'
  migrationId?: number
  migrated: number
}

export default class CloudConnexaMigrationService {
  constructor(private readonly client: CloudConnexaService = new CloudConnexaService()) {}

  async migrateIfAccountChanged(): Promise<CloudConnexaMigrationResult> {
    const gateways = await Gateway.query().where('vpn_provider', 'cloudconnexa')
    if (!gateways.length) return { status: 'skipped', migrated: 0 }

    const latest = await db
      .from('vpn_account_migrations')
      .where('provider', 'cloudconnexa')
      .orderBy('id', 'desc')
      .first()
    const history = latest ? { migrationId: Number(latest.id) } : {}
    if (latest?.status === 'cleanup_pending')
      return { status: 'cleanup_pending', ...history, migrated: 0 }
    if (latest && latest.status !== 'completed')
      return { status: 'reconciliation_required', ...history, migrated: 0 }

    for (const gateway of gateways) {
      const { networkId, connectorId, routeId } = gatewayVpnResources(gateway)
      if (
        !gateway.managementIpAddress ||
        !networkId ||
        !connectorId ||
        !routeId ||
        !(await this.client.ownsGatewayResources(gateway.managementIpAddress, {
          networkId,
          connectorId,
          ipServiceId: routeId,
        }))
      ) {
        // Keep the active profile and recorded resources until a verified VPN cutover is available.
        return { status: 'reconciliation_required', ...history, migrated: 0 }
      }
    }

    return { status: 'skipped', ...history, migrated: 0 }
  }
}
