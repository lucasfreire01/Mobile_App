import type Gateway from '#models/gateway'
import GatewayEthernetConfig from '#models/gateway_ethernet_config'
import { ensureAllowedSshAddress } from '#services/gateway_ssh_address_policy'
import GatewayNetworkOperation from '#models/gateway_network_operation'
import db from '@adonisjs/lucid/services/db'
import { randomUUID } from 'node:crypto'
import { DateTime } from 'luxon'
export const MAX_ATTEMPTS = 5
export const BACKOFF_BASE_SECONDS = 30 // seconds per attempt

type ClaimedOperation = {
  operation: GatewayNetworkOperation
  processingToken: string
}

const PROCESSING_DURATION_MINUTES = 5

const ACTIVE_OPERATION_INDEX = 'gateway_network_operations_one_active_per_gateway'

function isActiveOperationConflict(error: unknown) {
  if (typeof error !== 'object' || error === null) {
    return false
  }

  const databaseError = error as { code?: unknown; constraint?: unknown }

  return databaseError.code === '23505' && databaseError.constraint === ACTIVE_OPERATION_INDEX
}

export default class GatewayNetworkOperationQueueService {
  async enqueue(gateway: Gateway, user: { id: number; email: string }) {
    const ethernetConfig = await GatewayEthernetConfig.query()
      .where('gateway_id', gateway.id)
      .firstOrFail()
    if (ethernetConfig.mode === 'static' && ethernetConfig.staticIpAddress) {
      ensureAllowedSshAddress(ethernetConfig.staticIpAddress)
    }

    const operationInProgress = await GatewayNetworkOperation.query()
      .where('gateway_id', gateway.id)
      .whereIn('status', ['pending', 'applying'])
      .first()

    if (operationInProgress) {
      return null
    }

    let operation: GatewayNetworkOperation

    try {
      operation = await GatewayNetworkOperation.create({
        gatewayId: gateway.id,
        action: ethernetConfig.mode === 'dhcp' ? 'apply_dhcp' : 'apply_static',
        status: 'pending',
        attempts: 0,
        availableAt: DateTime.now(),
        requestedByUserId: user.id,
        requestedByEmail: user.email,
        payload: {
          mode: ethernetConfig.mode,
          dhcpFallbackEnabled: ethernetConfig.dhcpFallbackEnabled,
          staticIpAddress: ethernetConfig.staticIpAddress,
          staticPrefixLength: ethernetConfig.staticPrefixLength,
          staticGateway: ethernetConfig.staticGateway,
          primaryDns: ethernetConfig.primaryDns,
          secondaryDns: ethernetConfig.secondaryDns,
        },
      })
    } catch (error) {
      if (isActiveOperationConflict(error)) {
        return null
      }

      throw error
    }

    return operation
  }

  async claimNext(): Promise<ClaimedOperation | null> {
    const processingToken = randomUUID()
    const now = DateTime.now()
    const processingExpiresAt = now.plus({
      minutes: PROCESSING_DURATION_MINUTES,
    })

    return db.transaction(async (trx) => {
      const nowValue = now.toFormat(trx.dialect.dateTimeFormat)

      await trx
        .from('gateway_network_operations')
        .where('status', 'applying')
        .where('processing_expires_at', '<=', nowValue)
        .where('attempts', '<', MAX_ATTEMPTS)
        .update({
          status: 'pending',
          available_at: nowValue,
          processing_token: null,
          processing_expires_at: null,
          error_code: 'E_GATEWAY_OPERATION_LEASE_EXPIRED',
          error_message: 'Worker lease expired before the operation finished.',
        })

      await trx
        .from('gateway_network_operations')
        .where('status', 'applying')
        .where('processing_expires_at', '<=', nowValue)
        .where('attempts', '>=', MAX_ATTEMPTS)
        .update({
          status: 'failed',
          finished_at: nowValue,
          processing_token: null,
          processing_expires_at: null,
          error_code: 'E_GATEWAY_OPERATION_LEASE_EXPIRED',
          error_message: 'Worker lease expired after the maximum number of attempts.',
        })

      const operation = await GatewayNetworkOperation.query({ client: trx })
        .where('status', 'pending')
        .where('available_at', '<=', nowValue)
        .orderBy('available_at', 'asc')
        .orderBy('id', 'asc')
        .forUpdate()
        .skipLocked()
        .first()

      if (!operation) {
        return null
      }

      operation.useTransaction(trx)
      operation.status = 'applying'
      operation.attempts += 1
      operation.startedAt = now
      operation.processingToken = processingToken
      operation.processingExpiresAt = processingExpiresAt
      await operation.save()

      return {
        operation,
        processingToken,
      }
    })
  }
}
