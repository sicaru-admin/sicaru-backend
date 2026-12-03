import { AsyncLocalStorage } from "node:async_hooks"
import type { PaymentRefund } from "mercadopago"
import { paymentIdentifier } from "./webhook"

type RefundLeaseDb = {
  raw<T>(statement: string, bindings: string[]): Promise<{ rows: T[] }>
}

type RefundIntent = {
  id: string
  paymentId: string
  db: RefundLeaseDb
  providerConfirmed?: boolean
}

export const refundIntent = new AsyncLocalStorage<RefundIntent>()
export const refundIntentId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export async function dispatchRefund(
  intent: RefundIntent,
  provider: Pick<PaymentRefund, "create" | "get">,
  remotePaymentId: string,
  nativeRefundId: string,
  amount: number
) {
  // Commit the reservation before the network request. Never send a second
  // POST for an uncertain refund, even across processes or native refund IDs.
  const { rows } = await intent.db.raw<{ id: string }>(
    `insert into mercadopago_refund_intent (id, payment_id, remote_payment_id, native_refund_id, amount)
     values (?, ?, ?, ?, ?) on conflict do nothing returning id`,
    [intent.id, intent.paymentId, remotePaymentId, nativeRefundId, String(amount)]
  )
  if (!rows.length) throw new Error("Mercado Pago refund already recorded or requires reconciliation")

  let remoteRefundId: string | undefined
  try {
    const requestOptions = { idempotencyKey: intent.id, retries: 0 }
    const created = await provider.create({
      payment_id: Number(remotePaymentId),
      body: { amount },
      requestOptions,
    })
    remoteRefundId = paymentIdentifier(created.id)
    if (remoteRefundId) {
      await intent.db.raw(
        "update mercadopago_refund_intent set remote_refund_id = ? where id = ?",
        [remoteRefundId, intent.id]
      )
    }
    if (!remoteRefundId) throw new Error("Missing refund ID")
    const confirmed = await provider.get({ payment_id: remotePaymentId, refund_id: remoteRefundId })
    if (paymentIdentifier(confirmed.id) !== remoteRefundId ||
        paymentIdentifier(confirmed.payment_id) !== remotePaymentId ||
        confirmed.amount !== amount || confirmed.status !== "approved") {
      throw new Error("Refund confirmation mismatch")
    }
    await intent.db.raw(
      "update mercadopago_refund_intent set provider_confirmed = true where id = ?",
      [intent.id]
    )
  } catch {
    throw new Error("Mercado Pago refund result is uncertain and requires reconciliation")
  }
  intent.providerConfirmed = true
  return remoteRefundId
}

export async function completeRefund(intent: RefundIntent) {
  if (!intent.providerConfirmed) return
  await intent.db.raw(
    "update mercadopago_refund_intent set completed_at = now() where id = ? and provider_confirmed",
    [intent.id]
  )
}
