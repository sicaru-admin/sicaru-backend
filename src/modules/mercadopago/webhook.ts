import { AsyncLocalStorage } from "node:async_hooks"
import { createHmac, timingSafeEqual } from "node:crypto"
import { BigNumber, MathBN, PaymentActions } from "@medusajs/framework/utils"
import type { PaymentSessionDTO, WebhookActionResult } from "@medusajs/framework/types"
import type { MercadoPagoPayment } from "./payment-intent"

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000
const PROVIDER_ID = "pp_mercadopago_mercadopago"

export const webhookReconciliation = new AsyncLocalStorage<true>()

type SignatureInput = {
  url: string
  headers: Record<string, string | string[] | undefined>
  body: unknown
  secret: string
  now: number
}

type VerifiedNotification =
  | { status: 200; paymentId: string }
  | { status: 400 | 401 }

export function paymentIdentifier(value: unknown): string | undefined {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    return
  }
  if (typeof value === "string" || typeof value === "number") {
    const id = String(value)
    return /^[1-9]\d{0,19}$/.test(id) ? id : undefined
  }
}

export function verifyNotification({
  url,
  headers,
  body,
  secret,
  now,
}: SignatureInput): VerifiedNotification {
  const { searchParams } = new URL(url, "http://localhost")
  const [queryId, ...extraIds] = searchParams.getAll("data.id")
  const paymentId = paymentIdentifier(queryId)
  const signature = headers["x-signature"]
  const requestId = headers["x-request-id"]
  if (!paymentId || extraIds.length || typeof signature !== "string" ||
      signature.length > 128 || typeof requestId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) {
    return { status: 401 }
  }

  const fields = signature.split(",").map((field) => field.trim().split("="))
  const ts = fields.find(([key]) => key === "ts")?.[1]
  const digest = fields.find(([key]) => key === "v1")?.[1]
  if (fields.length !== 2 || fields.some((pair) => pair.length !== 2) ||
      !ts || !/^(?:\d{10}|\d{13})$/.test(ts) || !digest || !/^[a-fA-F0-9]{64}$/.test(digest)) {
    return { status: 401 }
  }

  const sentAt = Number(ts) * (ts.length === 10 ? 1000 : 1)
  // Redeliveries can keep the original timestamp. Persisted payment state handles replay.
  if (sentAt > now + MAX_CLOCK_SKEW_MS) {
    return { status: 401 }
  }

  // Mercado Pago signs the query parameter, not the body. Payment IDs are decimal.
  const manifest = `id:${paymentId};request-id:${requestId};ts:${ts};`
  const expected = createHmac("sha256", secret).update(manifest).digest()
  if (!timingSafeEqual(expected, Buffer.from(digest, "hex"))) {
    return { status: 401 }
  }

  const [topic, ...extraTopics] = searchParams.getAll("type")
  const event = body as { type?: unknown; action?: unknown; data?: { id?: unknown } } | undefined
  if ((topic !== undefined && topic !== "payment") || extraTopics.length || event?.type !== "payment" ||
      (event.action !== undefined && event.action !== "payment.created" && event.action !== "payment.updated") ||
      paymentIdentifier(event.data?.id) !== paymentId) {
    return { status: 400 }
  }

  return { status: 200, paymentId }
}

type Session = Pick<PaymentSessionDTO, "id" | "provider_id" | "currency_code" | "amount" | "data">
type RemotePayment = MercadoPagoPayment
type Checkpoint = "authorized" | "captured" | "refunded" | "charged_back"
type Ledger = (paymentId: string, run: (
  applied: ReadonlySet<string>,
  record: (checkpoint: Checkpoint) => Promise<void>
) => Promise<void>) => Promise<boolean>

type PaymentWebhookDependencies = {
  collectorId: string
  liveMode: boolean
  lookupPayment: (paymentId: string) => Promise<RemotePayment>
  findSession: (sessionId: string, remote: RemotePayment) => Promise<Session | undefined>
  observeRejection?: (remote: RemotePayment) => Promise<void>
  processPayment: (result: WebhookActionResult) => Promise<void>
  withLedger: Ledger
  warn: (code: string) => void
}

export async function processVerifiedNotification(
  paymentId: string,
  deps: PaymentWebhookDependencies
): Promise<200 | 503> {
  try {
    const locked = await deps.withLedger(paymentId, async (applied, record) => {
      const remote = await deps.lookupPayment(paymentId)
      if (paymentIdentifier(remote.id) !== paymentId ||
          paymentIdentifier(remote.collector_id) !== deps.collectorId ||
          remote.live_mode !== deps.liveMode) {
        deps.warn("merchant_or_resource_mismatch")
        throw new Error("merchant_or_resource_mismatch")
      }

      const checkpoint = remote.status === "approved" ? "captured" : remote.status
      if (checkpoint !== "captured" && checkpoint !== "authorized" &&
          checkpoint !== "refunded" && checkpoint !== "charged_back") {
        if (checkpoint === "rejected") await deps.observeRejection?.(remote)
        return
      }
      if (applied.has(checkpoint) || (checkpoint === "authorized" && applied.has("captured")) ||
          ((checkpoint === "authorized" || checkpoint === "captured") &&
            (applied.has("refunded") || applied.has("charged_back")))) {
        return
      }

      const sessionId = remote.metadata?.session_id as unknown
      if (typeof sessionId !== "string" || !/^payses_[a-zA-Z0-9]{1,80}$/.test(sessionId)) {
        deps.warn("unlinked_payment")
        return
      }

      const session = await deps.findSession(sessionId, remote)
      // A provider notification may race creation of the local payment data.
      if (!session || !paymentIdentifier(session.data?.id)) {
        throw new Error("session_unavailable")
      }
      if (session.id !== sessionId || session.provider_id !== PROVIDER_ID ||
          paymentIdentifier(session.data?.id) !== paymentId ||
          session.currency_code.toUpperCase() !== "MXN" || remote.currency_id !== "MXN" ||
          typeof remote.transaction_amount !== "number" || !Number.isFinite(remote.transaction_amount) ||
          remote.transaction_amount <= 0 || !MathBN.eq(session.amount, remote.transaction_amount)) {
        deps.warn("session_or_amount_mismatch")
        throw new Error("session_or_amount_mismatch")
      }

      if (checkpoint === "refunded" || checkpoint === "charged_back") {
        await record(checkpoint)
        deps.warn("requires_financial_reconciliation")
        return
      }

      await deps.processPayment({
        action: checkpoint === "captured" ? PaymentActions.SUCCESSFUL : PaymentActions.AUTHORIZED,
        data: { session_id: sessionId, amount: new BigNumber(session.amount) },
      })
      await record(checkpoint)
    })
    return locked ? 200 : 503
  } catch {
    deps.warn("retryable_failure")
    return 503
  }
}
