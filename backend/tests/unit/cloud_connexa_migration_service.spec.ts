import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import Gateway from '#models/gateway'
import CloudConnexaMigrationService from '#services/cloud_connexa_migration_service'
import CloudConnexaService, { type GatewayVpnResources } from '#services/cloud_connexa_service'

const resources = { networkId: 'network', connectorId: 'connector', routeId: 'service' }

class FakeCloudConnexa extends CloudConnexaService {
  matches = true
  checks: Array<{ ip: string; registered: GatewayVpnResources }> = []

  override async ownsGatewayResources(ip: string, registered: GatewayVpnResources) {
    this.checks.push({ ip, registered })
    return this.matches
  }

  override async createGatewayResources(): Promise<GatewayVpnResources> {
    throw new Error('Migration must not create resources before verified cutover')
  }

  override async deleteNetwork() {
    throw new Error('Migration must not delete resources before verified cutover')
  }
}

test.group('CloudConnexa account migration', (group) => {
  group.each.setup(async () => {
    await db.from('vpn_account_migrations').delete()
    await Gateway.query().delete()
  })

  async function gateway() {
    return Gateway.create({
      name: 'existing-gateway',
      managementIpAddress: '10.42.0.126',
      vpnProvider: 'cloudconnexa',
      vpnResources: resources,
    })
  }

  test('recognizes existing resources without creating migration history', async ({ assert }) => {
    const existing = await gateway()
    const fake = new FakeCloudConnexa()
    const service = new CloudConnexaMigrationService(fake)

    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await service.migrateIfAccountChanged(), { status: 'skipped', migrated: 0 })
    }

    assert.lengthOf(fake.checks, 2)
    assert.deepEqual(fake.checks[0], {
      ip: existing.managementIpAddress,
      registered: { networkId: 'network', connectorId: 'connector', ipServiceId: 'service' },
    })
    assert.isEmpty(await db.from('vpn_account_migrations'))
    await existing.refresh()
    assert.deepEqual(existing.vpnResources, resources)
  })

  test('keeps active resources when ownership is unconfirmed', async ({ assert }) => {
    const existing = await gateway()
    const fake = new FakeCloudConnexa()
    fake.matches = false

    assert.deepEqual(await new CloudConnexaMigrationService(fake).migrateIfAccountChanged(), {
      status: 'reconciliation_required',
      migrated: 0,
    })
    await existing.refresh()
    assert.deepEqual(existing.vpnResources, resources)
    assert.isEmpty(await db.from('vpn_account_migrations'))
  })

  test('preserves historical snapshots requiring reconciliation', async ({ assert }) => {
    await gateway()
    const fake = new FakeCloudConnexa()
    await db.table('vpn_account_migrations').insert({
      provider: 'cloudconnexa',
      account_identity: 'previous-account',
      status: 'pending',
      gateway_snapshots: JSON.stringify([{ old: resources }]),
      started_at: new Date(),
      created_at: new Date(),
      updated_at: new Date(),
    })
    const before = await db.from('vpn_account_migrations')
    const result = await new CloudConnexaMigrationService(fake).migrateIfAccountChanged()

    assert.equal(result.status, 'reconciliation_required')
    assert.deepEqual(await db.from('vpn_account_migrations'), before)
    assert.isEmpty(fake.checks)
  })

  test('skips tenants without CloudConnexa gateways', async ({ assert }) => {
    const fake = new FakeCloudConnexa()
    const service = new CloudConnexaMigrationService(fake)

    assert.deepEqual(await service.migrateIfAccountChanged(), { status: 'skipped', migrated: 0 })
    assert.isEmpty(fake.checks)
    assert.isEmpty(await db.from('vpn_account_migrations'))
  })
})
