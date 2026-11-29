import { createHmac } from "node:crypto"
import { PaymentActions } from "@medusajs/framework/utils"
import { Payment } from "mercadopago"
import MercadoPagoProviderService from "../service"
import { processVerifiedNotification, verifyNotification, webhookReconciliation } from "../webhook"

const paymentId = "123456"
const sessionId = "payses_LocalTest"
const requestId = "test-request"
const secret = "synthetic-only"
const now = 1795920000000
const url = `/hooks/payment/mercadopago_mercadopago?data.id=${paymentId}&type=payment`
const body = { type: "payment", action: "payment.updated", data: { id: paymentId } }

function signed(ts = String(now / 1000)) {
  const digest = createHmac("sha256", secret)
    .update(`id:${paymentId};request-id:${requestId};ts:${ts};`).digest("hex")
  return {
    "x-request-id": requestId,
    "x-signature": `ts=${ts},v1=${digest}`,
  }
}

describe("webhook signature", () => {
  const input = { url, headers: signed(), body, secret, now }

  it.each([String(now), String(now / 1000)])("accepts the signed decimal ID with ts=%s", (ts) => {
    expect(verifyNotification({ ...input, headers: signed(ts) })).toEqual({ status: 200, paymentId })
  })

  it.each([
    { headers: {} },
    { headers: { ...signed(), "x-request-id": "other" } },
    { headers: { ...signed(), "x-request-id": [requestId, requestId] } },
    { headers: { ...signed(), "x-signature": signed()["x-signature"] + ",ts=1795920000" } },
    { headers: { ...signed(), "x-signature": signed()["x-signature"] + "zz" } },
    { headers: signed(String(now + 6 * 60 * 1000)) },
    { url: url.replace(paymentId, "987654") },
    { url: url + "&data.id=123456" },
    { url: url.replace(`data.id=${paymentId}&`, "") },
  ])("rejects invalid, future-dated or ambiguous signed fields", (overrides) => {
    expect(verifyNotification({ ...input, ...overrides })).toEqual({ status: 401 })
  })

  it("accepts an authenticated delayed delivery even if it has no topic in the query", () => {
    const delayed = signed(String(now - 8 * 24 * 60 * 60 * 1000))
    expect(verifyNotification({
      ...input,
      url: url.replace("&type=payment", ""),
      headers: delayed,
    })).toEqual({ status: 200, paymentId })
  })

  it.each([
    { body: { ...body, data: { id: "987654" } } },
    { body: { ...body, data: {}, id: paymentId } },
    { body: { ...body, data: { id: Number.MAX_SAFE_INTEGER + 1 } } },
    { body: { ...body, type: "order" } },
    { body: { ...body, action: "payment.deleted" } },
    { url: url.replace("type=payment", "type=order") },
  ])("rejects a mismatched topic, action, or body ID", (overrides) => {
    expect(verifyNotification({ ...input, ...overrides })).toEqual({ status: 400 })
  })
})

type Dependencies = Parameters<typeof processVerifiedNotification>[1]

function fixture() {
  const receipts = new Set<string>()
  const provider = {
    id: Number(paymentId), collector_id: 51, live_mode: false, status: "approved",
    transaction_amount: 99, currency_id: "MXN", metadata: { session_id: sessionId },
  }
  const session = {
    id: sessionId, provider_id: "pp_mercadopago_mercadopago",
    currency_code: "mxn", amount: "99", data: { id: paymentId },
  }
  const deps = {
    collectorId: "51",
    liveMode: false,
    lookupPayment: jest.fn(async () => provider),
    findSession: jest.fn(async () => session),
    processPayment: jest.fn(async (_input: Parameters<Dependencies["processPayment"]>[0]) => {}),
    withLedger: (async (_id, run) => {
      await run(receipts, async (checkpoint) => { receipts.add(checkpoint) })
      return true
    }) satisfies Dependencies["withLedger"],
    warn: jest.fn(),
  }
  return { provider, session, deps, receipts }
}

describe("verified payment reconciliation", () => {
  it("processes only one authorization and one capture, with no status regression", async () => {
    const { deps, provider, receipts } = fixture()
    provider.status = "authorized"
    await processVerifiedNotification(paymentId, deps)
    await processVerifiedNotification(paymentId, deps)
    provider.status = "approved"
    await processVerifiedNotification(paymentId, deps)
    await processVerifiedNotification(paymentId, deps)
    provider.status = "authorized"
    await processVerifiedNotification(paymentId, deps)

    expect(receipts).toEqual(new Set(["authorized", "captured"]))
    expect(deps.processPayment.mock.calls.map(([input]) => input.action)).toEqual([
      PaymentActions.AUTHORIZED, PaymentActions.SUCCESSFUL,
    ])
  })

  it.each([
    { status: "pending" },
    { status: "rejected" },
    { metadata: { session_id: "invalid" } },
  ])("does not mutate Medusa when the provider reports %j", async (changes) => {
    const { deps, provider, receipts } = fixture()
    Object.assign(provider, changes)
    expect(await processVerifiedNotification(paymentId, deps)).toBe(200)
    expect(deps.processPayment).not.toHaveBeenCalled()
    expect(receipts.size).toBe(0)
  })

  it.each([
    { collector_id: 78 },
    { live_mode: true },
    { id: 4321 },
    { transaction_amount: 12 },
    { transaction_amount: 0 },
    { currency_id: "USD" },
  ])("keeps a verified but conflicting payment retryable for %j", async (changes) => {
    const { deps, provider, receipts } = fixture()
    Object.assign(provider, changes)
    expect(await processVerifiedNotification(paymentId, deps)).toBe(503)
    expect(deps.processPayment).not.toHaveBeenCalled()
    expect(receipts.size).toBe(0)
  })

  it.each(["refunded", "charged_back"])("records %s for human reconciliation once", async (status) => {
    const { deps, provider, receipts } = fixture()
    provider.status = status
    expect(await processVerifiedNotification(paymentId, deps)).toBe(200)
    expect(await processVerifiedNotification(paymentId, deps)).toBe(200)
    expect(receipts).toEqual(new Set([status]))
    expect(deps.warn).toHaveBeenCalledTimes(1)
    provider.status = "authorized"
    expect(await processVerifiedNotification(paymentId, deps)).toBe(200)
    expect(deps.processPayment).not.toHaveBeenCalled()
  })

  it("rejects a remote resource linked to another local payment or provider", async () => {
    const { deps, session } = fixture()
    deps.findSession.mockResolvedValueOnce({ ...session, data: { id: "456" } })
    deps.findSession.mockResolvedValueOnce({ ...session, provider_id: "pp_system_default" })
    expect(await processVerifiedNotification(paymentId, deps)).toBe(503)
    expect(await processVerifiedNotification(paymentId, deps)).toBe(503)
    expect(deps.processPayment).not.toHaveBeenCalled()
  })

  it("returns 503 on connection failure without exposing SDK details and permits redelivery", async () => {
    const { deps, receipts } = fixture()
    deps.lookupPayment.mockRejectedValueOnce(new Error("synthetic upstream details"))
    expect(await processVerifiedNotification(paymentId, deps)).toBe(503)
    expect(deps.warn).toHaveBeenCalledWith("retryable_failure")
    expect(deps.processPayment).not.toHaveBeenCalled()
    expect(receipts.size).toBe(0)
    expect(await processVerifiedNotification(paymentId, deps)).toBe(200)
    expect(deps.processPayment).toHaveBeenCalledTimes(1)
  })

  it("keeps the notification retryable when the workflow or lock fails", async () => {
    const { deps, receipts } = fixture()
    deps.processPayment.mockRejectedValueOnce(new Error("workflow rolled back"))
    expect(await processVerifiedNotification(paymentId, deps)).toBe(503)
    expect(receipts.size).toBe(0)
    expect(await processVerifiedNotification(paymentId, { ...deps, withLedger: async () => false })).toBe(503)
    expect(await processVerifiedNotification(paymentId, deps)).toBe(200)
    expect(receipts.size).toBe(1)
  })
})

describe("provider writes during webhook reconciliation", () => {
  it("leaves cancellation to financial reconciliation if a native compensation fails", async () => {
    const cancel = jest.spyOn(Payment.prototype, "cancel").mockResolvedValue({} as never)
    const provider = new MercadoPagoProviderService(
      { logger: { info: jest.fn(), error: jest.fn() } },
      { accessToken: "synthetic-only" },
    )
    try {
      await expect(webhookReconciliation.run(true, () => provider.cancelPayment({ data: { id: paymentId } })))
        .rejects.toThrow("Webhook cancellation requires financial reconciliation")
      expect(cancel).not.toHaveBeenCalled()
    } finally {
      cancel.mockRestore()
    }
  })
})
