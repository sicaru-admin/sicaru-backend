import type { IPaymentModuleService, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MathBN, Modules, PaymentSessionStatus } from "@medusajs/framework/utils"
import { mapMPStatusToMedusa } from "../modules/mercadopago/utils"
import { type MercadoPagoPayment, sessionPaymentData } from "../modules/mercadopago/payment-intent"
import { paymentIdentifier } from "../modules/mercadopago/webhook"

export type Attempt = {
  id: string
  cart_id: string
  collection_id: string
  fingerprint: string
  amount: string
  session_id: string | null
  remote_id: string | null
  dispatched_at: Date | null
  rejected: boolean
}

type Sql = {
  raw<T>(query: string, bindings: string[]): Promise<{ rows: T[] }>
  transaction<T>(callback: (tx: Sql) => Promise<T>): Promise<T>
}

export const attemptDb = (scope: MedusaContainer) =>
  scope.resolve<Sql>(ContainerRegistrationKeys.PG_CONNECTION)
export const paymentModule = (scope: MedusaContainer) =>
  scope.resolve<IPaymentModuleService>(Modules.PAYMENT)

// Hold at most two pooled connections for locking per API process. The actual
// attempt writes commit separately and survive a crash during the provider call.
let activeLocks = 0
export async function lockPaymentCart<T>(db: Sql, cartId: string, callback: () => Promise<T>): Promise<T | undefined> {
  if (activeLocks >= 2) return
  activeLocks += 1
  try {
    return await db.transaction(async (tx) => {
      const { rows: [lock] } = await tx.raw<{ acquired: boolean }>(
        "select pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) as acquired",
        ["sicaru.mercadopago.attempt", cartId],
      )
      return lock?.acquired ? await callback() : undefined
    })
  } finally {
    activeLocks -= 1
  }
}

export async function bindRemotePayment(
  scope: MedusaContainer,
  db: Sql,
  attempt: Attempt,
  remote: MercadoPagoPayment,
  merchant: string,
  live: boolean
) {
  const id = paymentIdentifier(remote.id)
  if (!id || !attempt.dispatched_at || !attempt.session_id ||
      (attempt.remote_id && attempt.remote_id !== id) ||
      paymentIdentifier(remote.collector_id) !== merchant || remote.live_mode !== live ||
      remote.external_reference !== attempt.id || remote.metadata?.session_id !== attempt.session_id ||
      remote.currency_id !== "MXN" || typeof remote.transaction_amount !== "number" ||
      !Number.isFinite(remote.transaction_amount) || !MathBN.eq(remote.transaction_amount, attempt.amount) ||
      !remote.status) {
    throw new Error("Mercado Pago attempt correlation failed")
  }
  const service = paymentModule(scope)
  const [local] = await service.listPaymentSessions({ id: attempt.session_id }, { take: 1 })
  if (!local || local.payment_collection_id !== attempt.collection_id ||
      local.data?.sicaru_attempt_id !== attempt.id ||
      (local.data?.id && paymentIdentifier(local.data.id) !== id) ||
      local.currency_code.toUpperCase() !== "MXN" || !MathBN.eq(local.amount, attempt.amount)) {
    throw new Error("Medusa payment session correlation failed")
  }
  const rejected = remote.status === "rejected"
  if (rejected && (local.status === PaymentSessionStatus.AUTHORIZED || local.status === PaymentSessionStatus.CAPTURED)) {
    throw new Error("Authorized payment requires reconciliation before rejection")
  }
  const update = !local.data.id || (rejected && local.status !== PaymentSessionStatus.ERROR)
  const session = !update ? local : await service.updatePaymentSession({
    id: local.id,
    amount: local.amount,
    currency_code: local.currency_code,
    status: mapMPStatusToMedusa(remote.status),
    data: sessionPaymentData(remote, attempt.id, local.id),
  })
  await db.raw("update mercadopago_payment_attempt set remote_id = ?, rejected = ?::boolean, updated_at = now() where id = ?",
    [id, String(rejected), attempt.id])
  return session
}

export async function recoverDispatchedWebhook(
  scope: MedusaContainer,
  sessionId: string,
  remote: MercadoPagoPayment,
  merchant: string,
  live: boolean
) {
  if (!remote.external_reference || !/^[0-9a-f-]{36}$/.test(remote.external_reference)) return
  const db = attemptDb(scope)
  const { rows: [candidate] } = await db.raw<Attempt>(
    "select * from mercadopago_payment_attempt where id = ? and session_id = ?",
    [remote.external_reference, sessionId],
  )
  if (!candidate) return
  if (candidate.rejected && remote.status === "rejected" && candidate.remote_id === paymentIdentifier(remote.id)) return
  const session = await lockPaymentCart(db, candidate.cart_id, async () => {
    const { rows: [attempt] } = await db.raw<Attempt>(
      "select * from mercadopago_payment_attempt where id = ?",
      [candidate.id],
    )
    return await bindRemotePayment(scope, db, attempt, remote, merchant, live)
  })
  if (!session) throw new Error("Mercado Pago attempt is being reconciled")
  return session
}
