import { MedusaService, Module, model } from "@medusajs/framework/utils"

const Receipt = model.define("mercadopago_webhook_receipt", {
  id: model.id().primaryKey(),
  payment_id: model.text(),
  checkpoint: model.enum(["authorized", "captured", "refunded", "charged_back"]),
}).indexes([{ on: ["payment_id", "checkpoint"], unique: true }])

class ReceiptService extends MedusaService({ Receipt }) {}

export default Module("mercadoPagoWebhookReceipt", { service: ReceiptService })
