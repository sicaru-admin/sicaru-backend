import { defineMiddlewares } from "@medusajs/framework/http"
import { mercadoPagoWebhook } from "./mercadopago-webhook"

export default defineMiddlewares({
  routes: [
    {
      matcher: "/hooks/payment/mercadopago_mercadopago",
      methods: ["POST"],
      bodyParser: { sizeLimit: "32kb" },
      middlewares: [mercadoPagoWebhook],
    },
  ],
})
