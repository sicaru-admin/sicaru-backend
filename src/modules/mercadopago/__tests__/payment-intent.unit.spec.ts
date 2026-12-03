import type { Payment } from "mercadopago"
import MercadoPagoProviderService from "../service"
import { paymentDetails, reserveMercadoPagoSession, submitPayment } from "../payment-intent"

const reserved = "ae454c49-5ddd-4073-8817-18c45fe093c3"

it("reserves a native Medusa session only in the guarded context", async () => {
  const provider = new MercadoPagoProviderService(
    { logger: { info: jest.fn(), error: jest.fn() } },
    { accessToken: "synthetic-only" },
  )
  const input = { amount: 290, currency_code: "mxn", data: { sicaru_attempt_id: reserved } }
  await expect(provider.initiatePayment(input)).rejects.toThrow("requires a reserved payment attempt")
  await expect(reserveMercadoPagoSession.run(reserved, () => provider.initiatePayment(input)))
    .resolves.toEqual({ id: reserved, status: "pending", data: { sicaru_attempt_id: reserved } })
})

it("uses the persistent UUID and session in the one provider request", async () => {
  const create = jest.fn().mockResolvedValue({ id: 123 })
  const client = { create } as unknown as Payment
  const details = paymentDetails.parse({
    token: "synthetic-card",
    payment_method_id: "visa",
    notification_url: "https://example.invalid",
  })
  const attempt = { id: reserved, amount: "290", session_id: "payses_synthetic" }
  await submitPayment(client, details, attempt, "payment@example.invalid")
  const [request] = create.mock.calls[0]
  expect(request.requestOptions).toEqual({ idempotencyKey: reserved, retries: 0 })
  expect(request.body).toMatchObject({
    transaction_amount: 290, external_reference: reserved,
    metadata: { session_id: "payses_synthetic" },
  })
  expect(request.body).not.toHaveProperty("notification_url")
})

it("rejects unrecognized offline methods and a card request without a token", () => {
  expect(paymentDetails.safeParse({ payment_method_id: "visa" }).success).toBe(false)
  expect(paymentDetails.safeParse({ payment_method_id: "not-recognized" }).success).toBe(false)
  expect(paymentDetails.safeParse({ payment_method_id: "oxxo" }).success).toBe(true)
})
