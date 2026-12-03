import { defineMiddlewares } from "@medusajs/framework/http"
import { mercadoPagoWebhook } from "./mercadopago-webhook"
import { mercadoPagoInitiation } from "./mercadopago-initiation"

export default defineMiddlewares({
  routes: [
    {
      matcher: "/store/payment-collections/:id/payment-sessions",
      methods: ["POST"],
      middlewares: [mercadoPagoInitiation],
    },
    {
      matcher: "/hooks/payment/mercadopago_mercadopago",
      methods: ["POST"],
      bodyParser: { sizeLimit: "32kb" },
      middlewares: [mercadoPagoWebhook],
    },
  ],
})
