import type { HttpContext } from '@adonisjs/core/http'
import QueueHealthService from '#services/queue_health_service'

export default class QueueHealthsController {
  async show({ response }: HttpContext) {
    const payload = await new QueueHealthService().get()
    response.header('Cache-Control', 'private, max-age=5')
    return response.ok(payload)
  }
}
