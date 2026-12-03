import type { PaymentRefund } from "mercadopago"
import MercadoPagoProviderService from "../service"
import { completeRefund, dispatchRefund, refundIntent } from "../refund-intent"

const one = "731fc4d0-116d-46dd-a014-2ca86b49d8cb"
const two = "731fc4d0-116d-46dd-a014-2ca86b49d8cc"

// Model the new SQL constraints and commit boundary. Instances share the set
// of rows, while request state and provider clients can be recreated.
function fixtures() {
  const rows = new Map<string, { payment: string; done: boolean }>()
  const db = {
    async raw<T>(sql: string, bindings: string[]): Promise<{ rows: T[] }> {
      if (sql.startsWith("insert")) {
        const [id, , payment] = bindings
        if (rows.has(id) || [...rows.values()].some((r) => r.payment === payment && !r.done)) return { rows: [] }
        rows.set(id, { payment, done: false })
        return { rows: [{ id } as T] }
      }
      if (sql.includes("completed_at")) rows.get(bindings[0])!.done = true
      return { rows: [] }
    },
  }
  const create = jest.fn().mockResolvedValue({ id: 701 })
  const get = jest.fn().mockResolvedValue({ id: 701, payment_id: 501, amount: 75, status: "approved" })
  const provider: Pick<PaymentRefund, "create" | "get"> = { create, get }
  const intent = (id = one) => ({ id, paymentId: "pay_synthetic", db })
  return { intent, provider, create, get }
}

it("sends one refund during concurrent requests and passes the persistent key to Mercado Pago", async () => {
  const { intent, provider, create } = fixtures()
  const first = dispatchRefund(intent(), provider, "501", "native_one", 75)
  const repeats = [
    dispatchRefund(intent(), provider, "501", "native_two", 75),
    dispatchRefund(intent(two), provider, "501", "native_three", 75),
  ]
  const outcomes = await Promise.allSettled([first, ...repeats])
  expect(outcomes.map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected"])
  expect(create).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledWith({
    payment_id: 501, body: { amount: 75 }, requestOptions: { idempotencyKey: one, retries: 0 },
  })
})

it("holds an uncertain refund after a timeout and restart, even when Medusa generates a different ID", async () => {
  const { intent, provider, create } = fixtures()
  create.mockRejectedValueOnce(new Error("synthetic timeout detail"))
  await expect(dispatchRefund(intent(), provider, "501", "native_one", 75)).rejects.toThrow("requires reconciliation")
  const restarted = dispatchRefund(intent(), { ...provider }, "501", "new_native", 75)
  await expect(restarted).rejects.toThrow("requires reconciliation")
  await expect(dispatchRefund(intent(two), provider, "501", "next_native", 75)).rejects.toThrow("requires reconciliation")
  expect(create).toHaveBeenCalledTimes(1)
})

it("requires confirmed provider state and blocks another request until the local workflow finishes", async () => {
  const { intent, provider, get, create } = fixtures()
  const pending = intent()
  get.mockResolvedValueOnce({ id: 701, payment_id: 501, amount: 80, status: "approved" })
  await expect(dispatchRefund(pending, provider, "501", "native_one", 75)).rejects.toThrow("requires reconciliation")
  await completeRefund(pending)
  await expect(dispatchRefund(intent(two), provider, "501", "new_native", 75)).rejects.toThrow("requires reconciliation")
  expect(create).toHaveBeenCalledTimes(1)
})

it("permits another equal partial refund only with an independent key after completion", async () => {
  const { intent, provider, create, get } = fixtures()
  const original = intent()
  await expect(dispatchRefund(original, provider, "501", "native_one", 75)).resolves.toBe("701")
  await completeRefund(original)
  await expect(dispatchRefund(intent(), provider, "501", "native_duplicate", 75)).rejects.toThrow("already recorded")
  create.mockResolvedValueOnce({ id: 702 })
  get.mockResolvedValueOnce({ id: 702, payment_id: 501, amount: 75, status: "approved" })
  await expect(dispatchRefund(intent(two), provider, "501", "native_legitimate", 75)).resolves.toBe("702")
  expect(create).toHaveBeenCalledTimes(2)
})

it("fails closed when refund processing is disabled", async () => {
  const service = new MercadoPagoProviderService({ logger: console }, { accessToken: "synthetic-only" })
  await expect(refundIntent.run(fixtures().intent(), () => service.refundPayment({
    data: { id: 501 }, amount: 75, context: { idempotency_key: "refund_synthetic" },
  }))).rejects.toThrow("enabled, keyed Admin request")
})

class CancelProvider extends MercadoPagoProviderService {
  constructor(private readonly stub: { get: jest.Mock; cancel: jest.Mock }) {
    super({ logger: console }, { accessToken: "synthetic-only" })
    this.payment_.get = stub.get
    this.payment_.cancel = stub.cancel
  }
}

it("confirms a cancellation after timeout and repeats it after restart with a fresh read only", async () => {
  const get = jest.fn()
    .mockResolvedValueOnce({ id: 501, status: "authorized" })
    .mockResolvedValue({ id: 501, status: "cancelled" })
  const cancel = jest.fn().mockRejectedValue(new Error("synthetic lost response"))
  const input = { data: { id: 501 } }
  await expect(new CancelProvider({ get, cancel }).cancelPayment(input))
    .resolves.toMatchObject({ data: { mp_status: "cancelled" } })
  await expect(new CancelProvider({ get, cancel }).cancelPayment(input))
    .resolves.toMatchObject({ data: { mp_status: "cancelled" } })
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(cancel).toHaveBeenCalledWith({ id: "501", requestOptions: { idempotencyKey: "cancel-501", retries: 0 } })
})

it.each([
  { id: 501, status: "authorized" },
  { id: 501, status: "approved" },
  { id: 999, status: "cancelled" },
])("does not acknowledge cancellation if remote confirmation is inconclusive: %j", async (after) => {
  const get = jest.fn().mockResolvedValueOnce({ id: 501, status: "authorized" }).mockResolvedValueOnce(after)
  const cancel = jest.fn().mockRejectedValue(new Error("synthetic timeout"))
  await expect(new CancelProvider({ get, cancel }).cancelPayment({ data: { id: 501 } }))
    .rejects.toThrow("requires reconciliation")
})

it("cancels concurrently using a single provider operation identity across instances", async () => {
  let cancelled = false
  const operations = new Set<string>()
  const get = jest.fn(async () => ({ id: 501, status: cancelled ? "cancelled" : "authorized" }))
  const cancel = jest.fn(async ({ requestOptions }) => {
    operations.add(requestOptions.idempotencyKey)
    cancelled = true
    return { id: 501, status: "cancelled" }
  })
  const input = { data: { id: 501 } }
  const results = await Promise.all([1, 2].map(() => new CancelProvider({ get, cancel }).cancelPayment(input)))
  expect(results.map((result) => result.data?.mp_status)).toEqual(["cancelled", "cancelled"])
  expect(operations.size).toBe(1)
})
