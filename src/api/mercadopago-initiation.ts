import { createHmac, randomUUID } from "node:crypto"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse, MedusaStoreRequest } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createPaymentSessionsWorkflow } from "@medusajs/medusa/core-flows"
import {
  getPaymentGateway, MP_PROVIDER_ID, paymentDetails, reserveMercadoPagoSession, submitPayment,
} from "../modules/mercadopago/payment-intent"
import { validateOxxoAmount } from "../modules/mercadopago/utils"
import { attemptDb, type Attempt, bindRemotePayment, lockPaymentCart, paymentModule } from "./mercadopago-attempt-store"

type RequestBody = { provider_id?: string; data?: unknown }

export async function mercadoPagoInitiation(
  request: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction
): Promise<void> {
  const req = request as MedusaStoreRequest<RequestBody>
  if (req.body?.provider_id !== MP_PROVIDER_ID) {
    // Medusa 2.13.1 replaces sessions at this endpoint when providers change.
    // A pilot using this gate cannot switch providers through the unguarded workflow.
    if (process.env.MERCADOPAGO_INITIATION_ENABLED === "true") {
      res.sendStatus(403)
      return
    }
    next()
    return
  }
  const gateway = getPaymentGateway()
  const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET
  if (process.env.MERCADOPAGO_INITIATION_ENABLED !== "true" ||
      process.env.MERCADOPAGO_WEBHOOK_PAUSED === "true" || !gateway || !secret) {
    res.sendStatus(503)
    return
  }

  const details = paymentDetails.safeParse(req.body.data)
  const collectionId = req.params.id
  if (!details.success || !/^pay_col_[a-zA-Z0-9]{1,80}$/.test(collectionId)) {
    res.sendStatus(400)
    return
  }
  const channels = req.publishable_key_context?.sales_channel_ids ?? []
  if (channels.length === 0) {
    res.sendStatus(403)
    return
  }

  const service = paymentModule(req.scope)
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  try {
    const { data: [link] } = await query.graph({
      entity: "cart_payment_collection",
      fields: ["cart_id"],
      filters: { payment_collection_id: collectionId },
    })
    if (!link?.cart_id) {
      res.sendStatus(404)
      return
    }
    const db = attemptDb(req.scope)
    const result = await lockPaymentCart(db, link.cart_id, async () => {
      const { data: [cart] } = await query.graph({
        entity: "cart",
        fields: ["id", "sales_channel_id", "email", "completed_at", "customer.id", "customer.has_account", "region_id"],
        filters: { id: link.cart_id },
      })
      if (!cart?.sales_channel_id || !cart.region_id || !channels.includes(cart.sales_channel_id) ||
          (cart.customer?.has_account && cart.customer.id !== req.auth_context?.actor_id)) {
        return { status: 404 }
      }
      const { data: [region] } = await query.graph({
        entity: "region",
        fields: ["id", "payment_providers.id"],
        filters: { id: cart.region_id },
      })
      if (!region?.payment_providers?.some((provider) => provider?.id === MP_PROVIDER_ID)) {
        return { status: 403 }
      }
      const collection = await service.retrievePaymentCollection(collectionId, { relations: ["payment_sessions"] })
      const amount = Number(collection.amount)
      if (!Number.isFinite(amount) || amount <= 0 || collection.currency_code.toUpperCase() !== "MXN" || !cart.email) {
        return { status: 409 }
      }
      if (details.data.payment_method_id === "oxxo") validateOxxoAmount(amount)
      const identity = details.data.token
        ? ["card", details.data.token]
        : ["offline", details.data.payment_method_id, details.data.attempt_id ?? ""]
      const fingerprint = createHmac("sha256", secret).update("mercadopago-payment-attempt\0")
        .update(JSON.stringify([cart.id, identity])).digest("hex")
      const { rows: [latest] } = await db.raw<Attempt>(
        "select * from mercadopago_payment_attempt where cart_id = ? order by created_at desc, id desc limit 1",
        [cart.id],
      )
      let attempt = latest
      if (!attempt || attempt.fingerprint !== fingerprint) {
        if (cart.completed_at || (attempt && !attempt.rejected)) return { status: 409 }
        if (collection.payment_sessions?.some((session) => session.id !== attempt?.session_id)) return { status: 409 }
        const { rows: [created] } = await db.raw<Attempt>(
          "insert into mercadopago_payment_attempt (id, cart_id, collection_id, fingerprint, amount) values (?, ?, ?, ?, ?) " +
          "on conflict (cart_id, fingerprint) do nothing returning *",
          [randomUUID(), cart.id, collectionId, fingerprint, String(amount)],
        )
        if (!created) return { status: 409 }
        attempt = created
      }
      if (attempt.collection_id !== collectionId || attempt.amount !== String(amount)) return { status: 409 }
      if (attempt.remote_id) {
        if (!collection.payment_sessions?.some((session) => session.id === attempt.session_id)) return { status: 409 }
        return { status: 200, collection }
      }
      if (cart.completed_at) return { status: 409 }

      if (!attempt.session_id) {
        const proposed = collection.payment_sessions?.find((session) => session.data?.sicaru_attempt_id === attempt.id)
        const native = proposed ?? await reserveMercadoPagoSession.run(attempt.id, async () => (
          await createPaymentSessionsWorkflow(req.scope).run({
            input: { payment_collection_id: collectionId, provider_id: MP_PROVIDER_ID,
              data: { sicaru_attempt_id: attempt.id } },
          })
        ).result)
        await db.raw("update mercadopago_payment_attempt set session_id = ?, updated_at = now() where id = ?",
          [native.id, attempt.id])
        attempt.session_id = native.id
      } else if (!collection.payment_sessions?.some((session) => session.id === attempt.session_id)) {
        return { status: 409 }
      }

      if (attempt.dispatched_at) {
        // A search can be eventually consistent. No match never permits a second POST.
        const matches = await gateway.client.search({ options: {
          external_reference: attempt.id, limit: 2, sort: "date_created", criteria: "desc",
          range: "date_created",
          begin_date: new Date(attempt.dispatched_at.getTime() - 300_000).toISOString(),
          end_date: "NOW",
        } })
        if (matches.results?.length !== 1 || !matches.results[0].id ||
            (matches.paging?.total !== undefined && matches.paging.total !== 1)) return { status: 503 }
        const remote = await gateway.client.get({ id: String(matches.results[0].id) })
        await bindRemotePayment(req.scope, db, attempt, remote, gateway.merchant, gateway.live)
      } else {
        const { rows: [sent] } = await db.raw<Attempt>(
          "update mercadopago_payment_attempt set dispatched_at = now(), updated_at = now() where id = ? returning *",
          [attempt.id],
        )
        const remote = await submitPayment(gateway.client, details.data,
          { id: sent.id, amount: sent.amount, session_id: attempt.session_id }, cart.email)
        await bindRemotePayment(req.scope, db, sent, remote, gateway.merchant, gateway.live)
      }
      return { status: 200, collection: await service.retrievePaymentCollection(collectionId, {
        relations: ["payment_sessions"],
      }) }
    })
    if (result?.status === 200) {
      res.status(200).json({ payment_collection: result.collection })
    } else {
      if (!result || result.status === 503) res.setHeader("Retry-After", "2")
      res.sendStatus(result?.status ?? 503)
    }
  } catch {
    req.scope.resolve(ContainerRegistrationKeys.LOGGER).warn("[MercadoPago initiation] reconciliation_required")
    res.setHeader("Retry-After", "2")
    res.sendStatus(503)
  }
}
