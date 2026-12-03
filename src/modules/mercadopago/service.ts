import {
  AbstractPaymentProvider,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"
import { MercadoPagoConfig, Payment, PaymentRefund } from "mercadopago"
import type { MercadoPagoOptions } from "./types"
import { webhookReconciliation } from "./webhook"
import { reserveMercadoPagoSession } from "./payment-intent"
import {
  mapMPStatusToMedusa,
  isOxxoPayment,
  isOfflinePayment,
} from "./utils"

type InjectedDependencies = {
  logger: { info: (...args: any[]) => void; error: (...args: any[]) => void }
}

class MercadoPagoProviderService extends AbstractPaymentProvider<MercadoPagoOptions> {
  static identifier = "mercadopago"

  protected logger_: InjectedDependencies["logger"]
  protected options_: MercadoPagoOptions
  protected client_: MercadoPagoConfig
  protected payment_: Payment
  protected refund_: PaymentRefund

  static validateOptions(options: Record<any, any>): void | never {
    if (!options.accessToken) {
      throw new Error(
        "Required option `accessToken` is missing in MercadoPago provider options."
      )
    }
  }

  constructor(container: InjectedDependencies, options: MercadoPagoOptions) {
    super(container, options)

    this.logger_ = container.logger
    this.options_ = options

    this.client_ = new MercadoPagoConfig({
      accessToken: options.accessToken,
      options: { timeout: 5000 },
    })
    this.payment_ = new Payment(this.client_)
    this.refund_ = new PaymentRefund(this.client_)
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const attemptId = reserveMercadoPagoSession.getStore()
    if (!attemptId || input.data?.sicaru_attempt_id !== attemptId) {
      throw new Error("Mercado Pago requires a reserved payment attempt")
    }
    return {
      id: attemptId,
      status: PaymentSessionStatus.PENDING,
      data: { sicaru_attempt_id: attemptId },
    }
  }

  async authorizePayment(
    input: AuthorizePaymentInput
  ): Promise<AuthorizePaymentOutput> {
    const mpPaymentId = input.data?.id as string | number | undefined

    if (!mpPaymentId) {
      return { status: PaymentSessionStatus.PENDING, data: input.data }
    }

    try {
      const mpPayment = await this.payment_.get({ id: String(mpPaymentId) })
      const status = mapMPStatusToMedusa(mpPayment.status || "pending")

      return {
        status,
        data: {
          ...(input.data || {}),
          mp_status: mpPayment.status,
        },
      }
    } catch {
      throw new Error("MercadoPago authorizePayment failed")
    }
  }

  async capturePayment(
    input: CapturePaymentInput
  ): Promise<CapturePaymentOutput> {
    const mpPaymentId = input.data?.id as string | number | undefined

    if (!mpPaymentId) {
      throw new Error("No MercadoPago payment ID to capture")
    }

    try {
      // Webhooks reconcile funds already captured by Mercado Pago. Normal admin
      // capture still uses the provider, with Medusa's capture idempotency key.
      const current = await this.payment_.get({ id: String(mpPaymentId) })
      if (current.status === "approved") {
        return { data: { ...input.data, mp_status: "approved", captured: true } }
      }
      if (webhookReconciliation.getStore() || isOfflinePayment(input.data) ||
          current.status !== "authorized") {
        throw new Error("Payment has not been captured by Mercado Pago")
      }

      const captured = await this.payment_.capture({
        id: String(mpPaymentId),
        requestOptions: { idempotencyKey: input.context?.idempotency_key },
      })
      if (captured.status !== "approved") {
        throw new Error("Mercado Pago did not confirm capture")
      }
      return { data: { ...input.data, mp_status: captured.status, captured: true } }
    } catch {
      throw new Error("MercadoPago capturePayment failed")
    }
  }

  async refundPayment(
    input: RefundPaymentInput
  ): Promise<RefundPaymentOutput> {
    const mpPaymentId = input.data?.id as string | number | undefined

    if (!mpPaymentId) {
      throw new Error("No MercadoPago payment ID to refund")
    }

    // OXXO payments cannot be refunded through the API
    if (isOxxoPayment(input.data)) {
      throw new Error(
        "OXXO payments cannot be refunded automatically. " +
          "A manual bank transfer refund is required. " +
          "Please contact the customer for their bank details."
      )
    }

    try {
      const refundAmount = Number(input.amount)
      const refundResult = await this.refund_.create({
        payment_id: Number(mpPaymentId),
        body: { amount: refundAmount },
      })

      return {
        data: {
          ...(input.data || {}),
          mp_status: "refunded",
          refund_id: refundResult.id,
        },
      }
    } catch (error: any) {
      throw new Error(
        `MercadoPago refundPayment failed: ${error.message || error}`
      )
    }
  }

  async cancelPayment(
    input: CancelPaymentInput
  ): Promise<CancelPaymentOutput> {
    if (webhookReconciliation.getStore()) {
      throw new Error("Webhook cancellation requires financial reconciliation")
    }
    const mpPaymentId = input.data?.id as string | number | undefined

    if (!mpPaymentId || input.data?.mp_status === "rejected") {
      return { data: input.data }
    }

    try {
      await this.payment_.cancel({ id: String(mpPaymentId) })

      return {
        data: {
          ...(input.data || {}),
          mp_status: "cancelled",
        },
      }
    } catch (error: any) {
      // If already cancelled, don't throw
      this.logger_.error(
        `MercadoPago cancelPayment error: ${error.message || error}`
      )
      return { data: input.data }
    }
  }

  async deletePayment(
    input: DeletePaymentInput
  ): Promise<DeletePaymentOutput> {
    return this.cancelPayment(input)
  }

  async retrievePayment(
    input: RetrievePaymentInput
  ): Promise<RetrievePaymentOutput> {
    const mpPaymentId = input.data?.id as string | number | undefined

    if (!mpPaymentId) {
      return { data: input.data }
    }

    try {
      const mpPayment = await this.payment_.get({ id: String(mpPaymentId) })

      return {
        data: {
          ...(input.data || {}),
          mp_status: mpPayment.status,
          transaction_amount: mpPayment.transaction_amount,
          payment_method_id: mpPayment.payment_method_id,
          status_detail: mpPayment.status_detail,
        },
      }
    } catch (error: any) {
      throw new Error(
        `MercadoPago retrievePayment failed: ${error.message || error}`
      )
    }
  }

  async getPaymentStatus(
    input: GetPaymentStatusInput
  ): Promise<GetPaymentStatusOutput> {
    const mpPaymentId = input.data?.id as string | number | undefined

    if (!mpPaymentId) {
      return { status: PaymentSessionStatus.PENDING }
    }

    try {
      const mpPayment = await this.payment_.get({ id: String(mpPaymentId) })
      return { status: mapMPStatusToMedusa(mpPayment.status || "pending") }
    } catch (error: any) {
      throw new Error(
        `MercadoPago getPaymentStatus failed: ${error.message || error}`
      )
    }
  }

  async updatePayment(
    input: UpdatePaymentInput
  ): Promise<UpdatePaymentOutput> {
    // MP doesn't support updating payment amounts directly.
    // Return current data without changes — a new payment session
    // will be created if the amount changes significantly.
    return {
      data: input.data,
      status: (input.data?.mp_status
        ? mapMPStatusToMedusa(input.data.mp_status as string)
        : undefined),
    }
  }

  async getWebhookActionAndData(
    _payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    // The 2.13.1 generic subscriber receives no query string. Only the dedicated
    // HTTP handler can verify the signed data.id and process this provider's events.
    return { action: PaymentActions.NOT_SUPPORTED }
  }
}

export default MercadoPagoProviderService
