import { Migration } from "@medusajs/framework/mikro-orm/migrations"

export class Migration20261128220000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table if not exists "mercadopago_webhook_receipt" (
      "id" text not null,
      "payment_id" text not null,
      "checkpoint" text check ("checkpoint" in ('authorized', 'captured', 'refunded', 'charged_back')) not null,
      "created_at" timestamptz not null default now(),
      "updated_at" timestamptz not null default now(),
      "deleted_at" timestamptz null,
      constraint "mercadopago_webhook_receipt_pkey" primary key ("id")
    );`)
    this.addSql(`create unique index if not exists "IDX_mp_webhook_receipt_payment_checkpoint"
      on "mercadopago_webhook_receipt" ("payment_id", "checkpoint") where "deleted_at" is null;`)
  }
}
