import { defineMiddlewares } from "@medusajs/framework/http"
import { mercadoPagoWebhook } from "./mercadopago-webhook"
import { mercadoPagoRefund } from "./mercadopago-refund"
import { mercadoPagoInitiation } from "./mercadopago-initiation"

export default defineMiddlewares({
  routes: [
    {
      matcher: "/store/payment-collections/:id/payment-sessions",
      methods: ["POST"],
      middlewares: [mercadoPagoInitiation],
    },
    {
      matcher: "/admin/payments/:id/refund",
      methods: ["POST"],
      middlewares: [mercadoPagoRefund],
    },
    {
      matcher: "/hooks/payment/mercadopago_mercadopago",
      methods: ["POST"],
      bodyParser: { sizeLimit: "32kb" },
      middlewares: [mercadoPagoWebhook],
    },
  ],
})
