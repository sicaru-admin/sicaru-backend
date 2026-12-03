import { randomUUID } from "node:crypto"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import type { IPaymentModuleService, MedusaContainer, WebhookActionResult } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules, PaymentActions } from "@medusajs/framework/utils"
import { completeCartWorkflow, processPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { MercadoPagoConfig, Payment } from "mercadopago"
import { paymentIdentifier, processVerifiedNotification, verifyNotification, webhookReconciliation } from "../modules/mercadopago/webhook"
import { recoverDispatchedWebhook } from "./mercadopago-attempt-store"

type Transaction = {
  raw: (query: string, bindings: string[]) => Promise<{ rows: Record<string, unknown>[] }>
}

export function paymentLedger(scope: MedusaContainer): Parameters<typeof processVerifiedNotification>[1]["withLedger"] {
  return (paymentId, run) => scope.resolve<{
    transaction: (callback: (transaction: Transaction) => Promise<boolean>) => Promise<boolean>
  }>(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (tx) => {
    // Transaction-scoped across replicas. A failed workflow leaves the receipt uncommitted.
    const lock = await tx.raw("SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS acquired", [
      "sicaru.mercadopago.webhook",
      paymentId,
    ])
    if (lock.rows[0]?.acquired !== true) {
      return false
    }
    const receipts = await tx.raw(
      "SELECT checkpoint FROM mercadopago_webhook_receipt WHERE payment_id = ? AND deleted_at IS NULL",
      [paymentId],
    )
    await run(new Set(receipts.rows.map((row) => String(row.checkpoint))), async (checkpoint) => {
      await tx.raw(
        "INSERT INTO mercadopago_webhook_receipt (id, payment_id, checkpoint) VALUES (?, ?, ?)",
        [`mpwh_${randomUUID()}`, paymentId, checkpoint],
      )
    })
    return true
  })
}

async function reconcileMedusa(scope: MedusaContainer, input: WebhookActionResult): Promise<void> {
  const data = input.data
  if (!data) {
    throw new Error("Missing verified payment data")
  }
  const service = scope.resolve<IPaymentModuleService>(Modules.PAYMENT)
  const [payment] = await service.listPayments({ payment_session_id: data.session_id }, { take: 1 })
  if (payment?.canceled_at) {
    throw new Error("Local payment requires reconciliation")
  }

  // A crash may leave Medusa committed and the receipt absent.
  const alreadyApplied = payment && (payment.captured_at || input.action === PaymentActions.AUTHORIZED)
  if (!alreadyApplied) {
    await processPaymentWorkflow(scope).run({ input })
  }

  const [session] = await service.listPaymentSessions({ id: data.session_id }, { take: 1 })
  if (!session) {
    throw new Error("Missing verified payment session")
  }
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cartLink] } = await query.graph({
    entity: "cart_payment_collection",
    fields: ["cart_id"],
    filters: { payment_collection_id: session.payment_collection_id },
  })
  if (!cartLink?.cart_id) {
    return
  }
  const { data: [orderLink] } = await query.graph({
    entity: "order_cart",
    fields: ["order_id"],
    filters: { cart_id: cartLink.cart_id },
  })
  if (!orderLink?.order_id) {
    await completeCartWorkflow(scope).run({ input: { id: cartLink.cart_id } })
  }
}

export async function mercadoPagoWebhook(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN
  const collectorId = paymentIdentifier(process.env.MERCADOPAGO_COLLECTOR_ID)
  const sandbox = process.env.MERCADOPAGO_SANDBOX
  if (process.env.MERCADOPAGO_WEBHOOK_PAUSED === "true" || !secret || !accessToken ||
      !collectorId || (sandbox !== "true" && sandbox !== "false")) {
    res.sendStatus(503)
    return
  }

  const result = verifyNotification({
    url: req.originalUrl,
    headers: req.headers,
    body: req.body,
    secret,
    now: Date.now(),
  })
  if (result.status !== 200) {
    res.sendStatus(result.status)
    return
  }

  const client = new Payment(new MercadoPagoConfig({ accessToken, options: { timeout: 5000 } }))
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
  const status = await processVerifiedNotification(result.paymentId, {
    collectorId,
    liveMode: sandbox === "false",
    lookupPayment: (id) => client.get({ id }),
    findSession: async (id, remote) => {
      const service = req.scope.resolve<IPaymentModuleService>(Modules.PAYMENT)
      const [session] = await service.listPaymentSessions({ id }, { take: 1 })
      return session?.data?.id ? session :
        await recoverDispatchedWebhook(req.scope, id, remote, collectorId, sandbox === "false")
    },
    observeRejection: async (remote) => {
      const id = remote.metadata?.session_id
      if (typeof id === "string") {
        await recoverDispatchedWebhook(req.scope, id, remote, collectorId, sandbox === "false")
      }
    },
    processPayment: async (input) => {
      await webhookReconciliation.run(true, () => reconcileMedusa(req.scope, input))
    },
    withLedger: paymentLedger(req.scope),
    warn: (code) => logger.warn(`[MercadoPago webhook] ${code}`),
  })

  res.sendStatus(status)
}
