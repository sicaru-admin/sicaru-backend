import { AsyncLocalStorage } from "node:async_hooks"
import { MercadoPagoConfig, Payment } from "mercadopago"
import { z } from "@medusajs/framework/zod"
import { getOxxoExpirationDate, validateOxxoAmount } from "./utils"
import { paymentIdentifier } from "./webhook"

export const MP_PROVIDER_ID = "pp_mercadopago_mercadopago"
export const reserveMercadoPagoSession = new AsyncLocalStorage<string>()

const offlineMethods = new Set(["oxxo", "spei", "clabe", "bancomer", "banamex"])
export const paymentDetails = z.object({
  token: z.string().min(1).max(256).optional(),
  payment_method_id: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  installments: z.number().int().min(1).max(60).default(1),
  issuer_id: z.string().regex(/^\d{1,15}$/).optional(),
  payer_identification: z.object({
    type: z.string().regex(/^[A-Za-z0-9_]{1,20}$/),
    number: z.string().regex(/^[A-Za-z0-9-]{1,40}$/),
  }).optional(),
  // Offline retries after a definitive rejection require an explicit new attempt.
  attempt_id: z.string().uuid().optional(),
}).refine((data) => data.token ? !offlineMethods.has(data.payment_method_id) : offlineMethods.has(data.payment_method_id))
export type PaymentDetails = z.infer<typeof paymentDetails>
export type MercadoPagoPayment = Omit<Awaited<ReturnType<Payment["get"]>>, "api_response">

export function getPaymentGateway() {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN
  const merchant = paymentIdentifier(process.env.MERCADOPAGO_COLLECTOR_ID)
  const sandbox = process.env.MERCADOPAGO_SANDBOX
  if (!accessToken || !merchant || (sandbox !== "true" && sandbox !== "false")) return
  return {
    client: new Payment(new MercadoPagoConfig({ accessToken, options: { timeout: 5000 } })),
    merchant,
    live: sandbox === "false",
  }
}

export async function submitPayment(
  client: Payment,
  input: PaymentDetails,
  attempt: { id: string; session_id: string; amount: string },
  email: string
) {
  const amount = Number(attempt.amount)
  const method = input.payment_method_id === "spei" ? "clabe" : input.payment_method_id
  if (method === "oxxo") validateOxxoAmount(amount)

  const body = {
    transaction_amount: amount,
    description: "Sicaru Payment",
    payer: { email, identification: input.payer_identification },
    payment_method_id: method,
    external_reference: attempt.id,
    metadata: { session_id: attempt.session_id },
    ...(input.token ? {
      token: input.token,
      installments: input.installments,
      capture: false,
      ...(input.issuer_id ? { issuer_id: Number(input.issuer_id) } : {}),
    } : { date_of_expiration: getOxxoExpirationDate() }),
  }
  // SDK 2.12 forwards retries to RestClient, although Options omits the field.
  const requestOptions = { idempotencyKey: attempt.id, retries: 0 }
  return await client.create({ body, requestOptions })
}

export function sessionPaymentData(remote: MercadoPagoPayment, attemptId: string, sessionId: string) {
  return {
    id: remote.id,
    sicaru_attempt_id: attemptId,
    session_id: sessionId,
    payment_method_id: remote.payment_method_id,
    payment_type_id: remote.payment_type_id,
    mp_status: remote.status,
    transaction_amount: remote.transaction_amount,
    currency_id: remote.currency_id,
    voucher_url: remote.transaction_details?.external_resource_url,
    barcode: remote.transaction_details?.barcode?.content,
    reference: remote.point_of_interaction?.transaction_data?.ticket_url,
    expiration_date: remote.date_of_expiration,
  }
}
