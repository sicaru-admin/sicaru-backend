import { Migration } from "@medusajs/framework/mikro-orm/migrations"

export class Migration20261203220000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table "mercadopago_refund_intent" (
      id text primary key,
      payment_id text not null,
      remote_payment_id text not null,
      native_refund_id text not null unique,
      amount numeric(20, 2) not null check (amount > 0),
      remote_refund_id text unique,
      provider_confirmed boolean not null default false,
      created_at timestamptz not null default now(),
      completed_at timestamptz
    );`)
    this.addSql(`create unique index "IDX_mp_refund_intent_open_payment"
      on "mercadopago_refund_intent" (remote_payment_id) where completed_at is null;`)
  }
}
