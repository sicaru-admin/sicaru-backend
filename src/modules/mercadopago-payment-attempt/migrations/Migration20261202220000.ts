import { Migration } from "@medusajs/framework/mikro-orm/migrations"

export class Migration20261202220000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table "mercadopago_payment_attempt" (
      id text primary key,
      cart_id text not null,
      collection_id text not null,
      fingerprint text not null,
      amount text not null,
      session_id text unique,
      remote_id text unique,
      dispatched_at timestamptz,
      rejected boolean not null default false,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      deleted_at timestamptz,
      unique (cart_id, fingerprint)
    );`)
    this.addSql(`create unique index "IDX_mp_payment_attempt_open_cart"
      on "mercadopago_payment_attempt" (cart_id) where not rejected;`)
    this.addSql(`create index "IDX_mp_payment_attempt_cart_created"
      on "mercadopago_payment_attempt" (cart_id, created_at desc);`)
  }
}
