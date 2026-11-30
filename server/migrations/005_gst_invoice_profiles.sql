-- GST invoice snapshots and customer billing profiles. Safe additive migration.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS invoice_details jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS provider_payment_reference text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_provider_payment_reference
  ON invoices(provider_payment_reference) WHERE provider_payment_reference IS NOT NULL;

CREATE TABLE IF NOT EXISTS billing_customer_profiles (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  legal_name text NOT NULL,
  gstin text,
  billing_address text NOT NULL,
  state_code char(2) NOT NULL,
  billing_email text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (gstin IS NULL OR gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  CHECK (state_code ~ '^[0-9]{2}$')
);
