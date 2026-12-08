import { parseGatewayNetworkConfigPayload } from '#validators/gateway_ethernet_config'
import Gateway from '#models/gateway'
import { resolveVpnProvider, gatewayVpnResources } from '#services/vpn/registry'
import type { ConfiguredVpnProvider } from '#services/vpn/types'
import GatewaySshService from '#services/gateway_ssh_service'
import { STATIC_ROLLBACK_TIMEOUT_SECONDS } from '#services/gateway_network_command_builder'
import { Exception } from '@adonisjs/core/exceptions'
import { DateTime } from 'luxon'
import GatewayLockService from '#services/gateway_lock_service'
import GatewayNetworkOperation from '#models/gateway_network_operation'
import GatewayNetworkOperationStateService from '#services/gateway_network_operation_state_service'
import {
  BACKOFF_BASE_SECONDS,
} from '#services/gateway_network_operation_quere_service'
import logger from '@adonisjs/core/services/logger'

const STATIC_ROLLBACK_RETRY_DELAY_SECONDS = STATIC_ROLLBACK_TIMEOUT_SECONDS + BACKOFF_BASE_SECONDS
export type GatewayNetworkConfigJobDependencies = {
  gatewayLockService?: Pick<GatewayLockService, 'acquire' | 'release'>
  gatewaySshService?: Pick<
    GatewaySshService,
    | 'configureDhcpFallback'
    | 'armStaticRollback'
    | 'cancelStaticRollback'
    | 'disableDhcpFallback'
    | 'disableDhcpFallbackAtAddress'
    | 'ensureConnectionAddress'
    | 'setEthernetModeDhcp'
    | 'setEthernetModeStatic'
    | 'waitForConnection'
    | 'getEthernetConfig'
  >
  vpnProvider?: Pick<ConfiguredVpnProvider, 'managementAddressMode' | 'updateRoutes'>
}

export default class GatewayNetworkConfigJob {
  readonly name = 'GatewayNetworkConfigJob'

  constructor(
    private operationId: number,
    private processingToken: string,
    private dependencies: GatewayNetworkConfigJobDependencies = {}
  ) {}

  async run() {
    const operation = await GatewayNetworkOperation.findOrFail(this.operationId)

    if (operation.status !== 'applying' || operation.processingToken !== this.processingToken) {
      throw new Exception('Gateway network operation is not owned by this worker.', {
        status: 409,
        code: 'E_GATEWAY_OPERATION_NOT_CLAIMED',
      })
    }

    const gateway = await Gateway.findOrFail(operation.gatewayId)
    const gatewayLockService = this.dependencies.gatewayLockService ?? new GatewayLockService()
    const lock = await gatewayLockService.acquire(gateway.id)
    const operationState = new GatewayNetworkOperationStateService()
    let staticRollbackArmed = false

    logger.info(
      {
        event: 'gateway_network_operation_started',
        operationId: operation.id,
        gatewayId: gateway.id,
        action: operation.action,
        attempt: operation.attempts,
      },
      'Gateway network operation started'
    )

    try {
      const payload = parseGatewayNetworkConfigPayload(operation.payload)

      if (!payload) {
        throw new Exception('Gateway network operation has an invalid payload.', {
          status: 422,
          code: 'E_GATEWAY_OPERATION_INVALID_PAYLOAD',
        })
      }

      const vpnProvider =
        this.dependencies.vpnProvider ?? (await resolveVpnProvider(gateway.vpnProvider))
      const routeId = gatewayVpnResources(gateway).routeId
      const sshService = this.dependencies.gatewaySshService ?? new GatewaySshService()

      if (
        vpnProvider.managementAddressMode === 'session' &&
        (payload.mode === 'static' || payload.dhcpFallbackEnabled)
      ) {
        throw new Exception('This LAN operation requires a static VPN management address.', {
          status: 422,
          code: 'E_VPN_STATIC_MANAGEMENT_IP_UNSUPPORTED',
        })
      }

      let updateRoutes: ((addresses: string[]) => Promise<void>) | undefined
      if (
        (payload.mode === 'static' || payload.dhcpFallbackEnabled) &&
        payload.staticIpAddress &&
        gateway.managementIpAddress !== payload.staticIpAddress
      ) {
        if (!vpnProvider.updateRoutes) {
          throw new Exception('The bound VPN provider does not support updating gateway routes.', {
            status: 422,
            code: 'E_VPN_ROUTE_UPDATE_UNSUPPORTED',
          })
        }
        if (!routeId) {
          throw new Exception('Gateway has no VPN route resource.', {
            status: 422,
            code: 'E_GATEWAY_NO_IP_SERVICE',
          })
        }
        updateRoutes = vpnProvider.updateRoutes.bind(vpnProvider, routeId)
      }
      if (operation.previousPayload === null) {
        const config = await sshService.getEthernetConfig(gateway)

        operation.previousPayload = {
          source: 'gateway_device',
          capturedAt: DateTime.now().toISO(),
          config,
        }

        await operation.save()
      }

      if (payload.mode === 'dhcp') {
        if (payload.dhcpFallbackEnabled) {
          if (
            !payload.staticIpAddress ||
            payload.staticPrefixLength === null ||
            !payload.staticGateway ||
            !payload.primaryDns
          ) {
            throw new Exception('DHCP fallback configuration is incomplete.', {
              status: 422,
              code: 'E_GATEWAY_DHCP_FALLBACK_CONFIG_INCOMPLETE',
            })
          }

          // Install the local recovery profile before DHCP restarts. If DHCP
          // never obtains a lease, only the gateway itself can still recover.
          //
          // The VPN provider must know the fallback address before the device needs
          // it. After DHCP is unavailable, the backend cannot add a route via
          // the gateway itself anymore.
          const currentAddress = sshService.ensureConnectionAddress(gateway)
          await updateRoutes?.([currentAddress, payload.staticIpAddress])

          await sshService.configureDhcpFallback(gateway, {
            ipAddress: payload.staticIpAddress,
            prefixLength: payload.staticPrefixLength,
            gateway: payload.staticGateway,
            primaryDns: payload.primaryDns,
            secondaryDns: payload.secondaryDns,
          })
        } else {
          await sshService.disableDhcpFallback(gateway)
        }

        await sshService.setEthernetModeDhcp(gateway)
        await operationState.markOperationAsApplied(operation)

        return {
          gatewayId: gateway.id,
          gatewayName: gateway.name,
          mode: payload.mode,
          dhcpFallbackEnabled: payload.dhcpFallbackEnabled,
          action: 'dhcp_applied',
          reconnectionExpected: true,
        }
      }

      if (
        !payload.staticIpAddress ||
        payload.staticPrefixLength === null ||
        !payload.staticGateway
      ) {
        throw new Exception('Static Ethernet configuration is incomplete.', {
          status: 422,
          code: 'E_GATEWAY_STATIC_CONFIG_INCOMPLETE',
        })
      }

      const currentAddress = sshService.ensureConnectionAddress(gateway)
      const nextAddress = payload.staticIpAddress

      await updateRoutes?.([currentAddress, nextAddress])

      const rollbackToken = await sshService.armStaticRollback(gateway)
      staticRollbackArmed = true

      await sshService.setEthernetModeStatic(gateway, {
        ipAddress: nextAddress,
        prefixLength: payload.staticPrefixLength,
        gateway: payload.staticGateway,
        primaryDns: payload.primaryDns,
        secondaryDns: payload.secondaryDns,
      })

      await sshService.waitForConnection(gateway, nextAddress)

      await sshService.cancelStaticRollback(gateway, nextAddress, rollbackToken)

      // A static primary configuration must not retain a DHCP recovery policy.
      await sshService.disableDhcpFallbackAtAddress(gateway, nextAddress)

      gateway.managementIpAddress = nextAddress
      gateway.wanIpAddress = nextAddress
      gateway.wanIpObservedAt = DateTime.now()
      gateway.status = 'online'
      gateway.lastSeenAt = DateTime.now()
      await gateway.save()

      await updateRoutes?.([nextAddress])

      await operationState.markOperationAsApplied(operation)

      return {
        gatewayId: gateway.id,
        gatewayName: gateway.name,
        mode: payload.mode,
        dhcpFallbackEnabled: payload.dhcpFallbackEnabled,
        action: 'static_applied',
        managementIpAddress: nextAddress,
      }
    } catch (error) {
      await operationState.markOperationAsFailed(operation, error, {
        minimumRetryDelaySeconds: staticRollbackArmed ? STATIC_ROLLBACK_RETRY_DELAY_SECONDS : 0,
      })

      throw error
    } finally {
      await gatewayLockService.release(gateway.id, lock.token)
      logger.debug(
        {
          event: 'gateway_network_lock_released',
          operationId: operation.id,
          gatewayId: gateway.id,
        },
        'Gateway network lock released'
      )
    }
  }
}
