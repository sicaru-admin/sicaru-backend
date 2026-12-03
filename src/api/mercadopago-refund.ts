import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { attemptDb } from "./mercadopago-attempt-store"
import { completeRefund, refundIntent, refundIntentId } from "../modules/mercadopago/refund-intent"

// The built-in Admin route still applies its authentication, refund policy,
// validation and workflow. This only carries the explicit request identity.
export function mercadoPagoRefund(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const authenticated = req as MedusaRequest & { auth_context?: { actor_id?: string; actor_type?: string } }
  const id = req.get("Idempotency-Key")
  if (process.env.MERCADOPAGO_REFUNDS_ENABLED !== "true" || !id || !refundIntentId.test(id) ||
      authenticated.auth_context?.actor_type !== "user" || !authenticated.auth_context.actor_id ||
      !/^pay_[A-Za-z0-9]+$/.test(req.params.id)) {
    next()
    return
  }

  const intent = { id, paymentId: req.params.id, db: attemptDb(req.scope) }
  res.once("finish", () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      void completeRefund(intent).catch(() => {
        req.scope.resolve(ContainerRegistrationKeys.LOGGER).error(
          "Mercado Pago refund completion receipt requires reconciliation"
        )
      })
    }
  })
  refundIntent.run(intent, next)
}
