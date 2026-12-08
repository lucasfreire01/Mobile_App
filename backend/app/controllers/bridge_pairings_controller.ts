import {
  bridgeSessionIdValidator,
  createBridgeSessionValidator,
  registerBridgeValidator,
  approveBridgeSessionValidator,
  bridgeTokenValidator,
  activateBridgeValidator,
  signedBridgeActivationValidator,
  bridgeReceiptValidator,
  downloadBridgeValidator,
  hasBridgeRegistrationFields,
  hasSignedBridgeActivation,
  bridgeAuthorizationToken,
} from '#validators/bridge_pairing'
import type { HttpContext } from '@adonisjs/core/http'
import BridgePairingService from '#services/bridge_pairing_service'
import BridgePackageService from '#services/bridge_package_service'
import env from '#start/env'
import { createReadStream } from 'node:fs'

export default class BridgePairingsController {
  private service = new BridgePairingService()

  async download({ auth, request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const input = await request.validateUsing(downloadBridgeValidator)
    const service = new BridgePackageService()
    const apiUrl = env.get('APP_URL')
    let artifact: Awaited<ReturnType<BridgePackageService['create']>>
    if (input.bridgeId && input.installationToken) {
      artifact = await service.createFromInstallationGrant(input.bridgeId, input.installationToken, input.platform, apiUrl)
    } else {
      await auth.authenticateUsing()
      const user = auth.getUserOrFail()
      if (!user.isAdmin) return response.forbidden({ message: 'Administrator access required.' })
      artifact = await service.create(user.id, input.platform, apiUrl)
    }
    if (response.response.destroyed) {
      await artifact.cleanup(true)
      return
    }
    const stream = createReadStream(artifact.path)
    let failed = false
    const timeout = setTimeout(() => {
      failed = true
      stream.destroy(new Error('Package transfer timed out'))
    }, 120_000)
    timeout.unref()
    response.onFinish((error, raw) => {
      clearTimeout(timeout)
      stream.destroy()
      void artifact.cleanup(failed || Boolean(error) || !raw.writableFinished).catch(() => {})
    })
    const extension = 'tar.gz'
    response.header('Content-Type', 'application/gzip')
    response.header(
      'Content-Disposition',
      `attachment; filename="saganexus-ponte-linux-x64.${extension}"`
    )
    response.header('Content-Length', String(artifact.bytes))
    response.header('X-Bridge-Installation-Expires-At', String(artifact.expiresAt))
    return response.stream(stream, () => {
      failed = true
      return ['Não foi possível transferir o pacote da ponte.', 503]
    })
  }

  async provision({ auth, request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const userId = auth.getUserOrFail().id
    if (!hasBridgeRegistrationFields(request.all())) {
      return response.created(await this.service.provisionBridge(userId))
    }
    const input = await request.validateUsing(registerBridgeValidator)
    return response.created(
      await this.service.registerBridge(userId, input.bridgeId, input.publicKey)
    )
  }

  async activate({ params, request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const { id } = await bridgeSessionIdValidator.validate({ id: params.id })
    if (request.hasBody() && hasSignedBridgeActivation(request.all())) {
      const { bridgeToken, proof: activationProof } = await request.validateUsing(signedBridgeActivationValidator)
      return response.created(await this.service.activateBridge(id, '', bridgeToken, activationProof))
    }
    const { token } = await bridgeTokenValidator.validate({
      token: bridgeAuthorizationToken(request.header('authorization')),
    })
    const { bridgeToken } = await request.validateUsing(activateBridgeValidator)
    return response.created(await this.service.activateBridge(id, token, bridgeToken))
  }

  async revoke({ auth, params, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const { id } = await bridgeSessionIdValidator.validate({ id: params.id })
    await this.service.revokeBridge(id, auth.getUserOrFail().id)
    return response.noContent()
  }

  async store({ request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const input = await request.validateUsing(createBridgeSessionValidator)
    const { token } = await bridgeTokenValidator.validate({
      token: bridgeAuthorizationToken(request.header('authorization')),
    })
    return response.created(
      await this.service.create(input.gatewayMacs, { bridgeId: input.bridgeId, token })
    )
  }

  async approve({ auth, params, request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const { id } = await bridgeSessionIdValidator.validate({ id: params.id })
    const input = await request.validateUsing(approveBridgeSessionValidator)
    const user = auth.getUserOrFail()
    return response.ok(await this.service.authorize(id, user.id, input, user.isAdmin))
  }

  async poll({ params, request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const { id } = await bridgeSessionIdValidator.validate({ id: params.id })
    const { token } = await bridgeTokenValidator.validate({
      token: bridgeAuthorizationToken(request.header('authorization')),
    })
    return response.ok(await this.service.poll(id, token))
  }

  async acknowledge({ params, request, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const { id } = await bridgeSessionIdValidator.validate({ id: params.id })
    const { token } = await bridgeTokenValidator.validate({
      token: bridgeAuthorizationToken(request.header('authorization')),
    })
    const { outcome } = await request.validateUsing(bridgeReceiptValidator)
    return response.ok(await this.service.acknowledge(id, token, outcome))
  }

  async show({ auth, params, response }: HttpContext) {
    response.header('Cache-Control', 'no-store')
    const { id } = await bridgeSessionIdValidator.validate({ id: params.id })
    const user = auth.getUserOrFail()
    return response.ok(await this.service.status(id, user.id, user.isAdmin))
  }
}
