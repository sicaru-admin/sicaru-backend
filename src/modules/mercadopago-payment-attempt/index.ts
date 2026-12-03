import { MedusaService, Module, model } from "@medusajs/framework/utils"

const Attempt = model.define("mercadopago_payment_attempt", {
  id: model.id().primaryKey(),
  cart_id: model.text(),
  collection_id: model.text(),
  fingerprint: model.text(),
  amount: model.text(),
  session_id: model.text().nullable(),
  remote_id: model.text().nullable(),
  dispatched_at: model.dateTime().nullable(),
  rejected: model.boolean().default(false),
}).indexes([
  { on: ["cart_id", "fingerprint"], unique: true },
  { on: ["session_id"], unique: true },
  { on: ["remote_id"], unique: true },
])

class AttemptService extends MedusaService({ Attempt }) {}

export default Module("mercadoPagoPaymentAttempt", { service: AttemptService })
