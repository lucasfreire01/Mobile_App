import type GatewayNetworkOperation from '#models/gateway_network_operation'
import { Exception } from '@adonisjs/core/exceptions'
import { DateTime } from 'luxon'
import GatewaySecurityAlertService from '#services/gateway_security_alert_service'
import { MAX_ATTEMPTS, BACKOFF_BASE_SECONDS } from '#services/gateway_network_operation_quere_service'
import logger from '@adonisjs/core/services/logger'

const NON_RETRYABLE_ERROR_CODES = new Set([
  'E_GATEWAY_SSH_HOST_KEY_MISMATCH',
  'E_VPN_PROVIDER_NOT_CONFIGURED',
  'E_VPN_PROVIDER_INVALID',
])

export default class GatewayNetworkOperationStateService {
  private shouldRetry(error: unknown) {
    return (
      error instanceof Exception &&
      error.status >= 500 &&
      !NON_RETRYABLE_ERROR_CODES.has(String(error.code))
    )
  }

  async markOperationAsApplied(operation: GatewayNetworkOperation) {
    operation.status = 'applied'
    operation.finishedAt = DateTime.now()
    operation.errorCode = null
    operation.errorMessage = null
    operation.processingToken = null
    operation.processingExpiresAt = null
    operation.availableAt = null
    await operation.save()

    logger.info(
      {
        event: 'gateway_network_operation_applied',
        operationId: operation.id,
        gatewayId: operation.gatewayId,
        action: operation.action,
        attempts: operation.attempts,
      },
      'Gateway network operation applied'
    )
  }

  async markOperationAsFailed(
    operation: GatewayNetworkOperation,
    error: unknown,
    options: { minimumRetryDelaySeconds: number } = { minimumRetryDelaySeconds: 0 }
  ) {
    const errorCode =
      error instanceof Exception && typeof error.code === 'string'
        ? error.code
        : 'E_GATEWAY_NETWORK_CONFIG_FAILED'

    const errorMessage = error instanceof Error ? error.message : 'Unexpected error.'

    operation.errorCode = errorCode
    operation.errorMessage = errorMessage
    operation.processingToken = null
    operation.processingExpiresAt = null

    if (this.shouldRetry(error) && operation.attempts < MAX_ATTEMPTS) {
      const retryDelay = Math.max(
        BACKOFF_BASE_SECONDS * 2 ** (operation.attempts - 1),
        options.minimumRetryDelaySeconds
      )

      operation.status = 'pending'
      operation.availableAt = DateTime.now().plus({ seconds: retryDelay })
      operation.startedAt = null
      operation.finishedAt = null
      await operation.save()

      logger.warn(
        {
          event: 'gateway_network_operation_retry_scheduled',
          operationId: operation.id,
          gatewayId: operation.gatewayId,
          action: operation.action,
          attempts: operation.attempts,
          retryDelaySeconds: retryDelay,
          errorCode,
        },
        'Gateway network operation retry scheduled'
      )

      return
    }

    operation.status = 'failed'
    operation.availableAt = null
    operation.finishedAt = DateTime.now()
    await operation.save()

    if (errorCode === 'E_GATEWAY_SSH_HOST_KEY_MISMATCH') {
      try {
        await new GatewaySecurityAlertService().openSshHostKeyMismatch(operation)
      } catch (alertError) {
        logger.error(
          {
            event: 'gateway_security_alert_creation_failed',
            operationId: operation.id,
            gatewayId: operation.gatewayId,
            error: alertError,
          },
          'Could not persist gateway security alert'
        )
      }
    }

    logger.error(
      {
        event: 'gateway_network_operation_failed',
        operationId: operation.id,
        gatewayId: operation.gatewayId,
        action: operation.action,
        attempts: operation.attempts,
        errorCode,
      },
      'Gateway network operation failed'
    )
  }
}
