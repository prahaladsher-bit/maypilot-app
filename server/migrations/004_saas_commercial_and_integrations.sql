-- MAYPILOT unified SaaS foundations: commercial plans, subscriptions,
-- provider payment records, OAuth credentials, and Help Desk tenant bridge.
-- This migration creates structures only; it does not activate any provider integration.

CREATE TABLE IF NOT EXISTS product_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product text NOT NULL CHECK (product IN ('socialpilot_ai','helpdesk','bundle')),
  plan_code text NOT NULL,
  display_name text NOT NULL,
  billing_interval text NOT NULL CHECK (billing_interval IN ('monthly','yearly')),
  currency char(3) NOT NULL DEFAULT 'INR',
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  limits_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(product,plan_code,billing_interval,currency)
);

-- Initial catalogue is configurable by Super Admin; values are stored in minor units.
INSERT INTO product_plans(product,plan_code,display_name,billing_interval,currency,amount_minor,limits_json) VALUES
 ('socialpilot_ai','starter','SocialPilot AI Starter','monthly','INR',99900,'{"workspaces":1,"social_accounts":5,"scheduled_posts_month":100}'::jsonb),
 ('socialpilot_ai','pro','SocialPilot AI Pro','monthly','INR',249900,'{"workspaces":3,"social_accounts":15,"scheduled_posts_month":500}'::jsonb),
 ('socialpilot_ai','agency','SocialPilot AI Agency','monthly','INR',499900,'{"workspaces":10,"social_accounts":50,"scheduled_posts_month":2000}'::jsonb),
 ('helpdesk','starter','Help Desk Starter','monthly','INR',99900,'{"agents":3,"tickets_month":500}'::jsonb),
 ('helpdesk','pro','Help Desk Pro','monthly','INR',249900,'{"agents":10,"tickets_month":2500}'::jsonb),
 ('helpdesk','business','Help Desk Business','monthly','INR',499900,'{"agents":30,"tickets_month":10000}'::jsonb),
 ('socialpilot_ai','starter','SocialPilot AI Starter','yearly','INR',995000,'{"workspaces":1,"social_accounts":5,"scheduled_posts_month":100}'::jsonb),
 ('socialpilot_ai','pro','SocialPilot AI Pro','yearly','INR',2489000,'{"workspaces":3,"social_accounts":15,"scheduled_posts_month":500}'::jsonb),
 ('socialpilot_ai','agency','SocialPilot AI Agency','yearly','INR',4979000,'{"workspaces":10,"social_accounts":50,"scheduled_posts_month":2000}'::jsonb),
 ('helpdesk','starter','Help Desk Starter','yearly','INR',995000,'{"agents":3,"tickets_month":500}'::jsonb),
 ('helpdesk','pro','Help Desk Pro','yearly','INR',2489000,'{"agents":10,"tickets_month":2500}'::jsonb),
 ('helpdesk','business','Help Desk Business','yearly','INR',4979000,'{"agents":30,"tickets_month":10000}'::jsonb)
ON CONFLICT(product,plan_code,billing_interval,currency) DO NOTHING;

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product text NOT NULL CHECK (product IN ('socialpilot_ai','helpdesk','bundle')),
  plan_id uuid NOT NULL REFERENCES product_plans(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','trialing','active','past_due','cancelled','expired','suspended')),
  billing_provider text CHECK (billing_provider IN ('razorpay','stripe','manual')),
  provider_customer_id text,
  provider_subscription_id text,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_org ON subscriptions(organization_id,status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_provider_ref ON subscriptions(billing_provider,provider_subscription_id) WHERE provider_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS payment_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  subscription_id uuid REFERENCES subscriptions(id),
  provider text NOT NULL CHECK (provider IN ('razorpay','stripe','manual')),
  provider_payment_id text,
  provider_order_id text,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('created','pending','authorized','captured','failed','refunded','partially_refunded')),
  provider_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider,provider_payment_id)
);
CREATE INDEX IF NOT EXISTS idx_payment_org_created ON payment_transactions(organization_id,created_at DESC);

CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  subscription_id uuid REFERENCES subscriptions(id),
  invoice_number text NOT NULL UNIQUE,
  currency char(3) NOT NULL,
  subtotal_minor bigint NOT NULL,
  tax_minor bigint NOT NULL DEFAULT 0,
  total_minor bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','issued','paid','void','overdue')),
  issued_at timestamptz,
  due_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('razorpay','stripe')),
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  processing_status text NOT NULL DEFAULT 'received' CHECK (processing_status IN ('received','processed','ignored','failed')),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE(provider,provider_event_id)
);

-- Generic OAuth storage. Tokens must be encrypted by the application before insert.
CREATE TABLE IF NOT EXISTS social_oauth_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  social_account_id uuid NOT NULL UNIQUE REFERENCES social_accounts(id) ON DELETE CASCADE,
  access_token_ciphertext text NOT NULL,
  refresh_token_ciphertext text,
  token_expires_at timestamptz,
  granted_scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  provider_app_id text,
  credential_status text NOT NULL DEFAULT 'active' CHECK (credential_status IN ('active','expired','revoked','needs_reauth')),
  last_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform_oauth_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  platform text NOT NULL REFERENCES platform_registry(platform),
  state_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON platform_oauth_states(expires_at);

-- Help Desk remains the existing PHP product. This is a secure tenant mapping/SSO bridge,
-- not a replacement for its live database or code.
CREATE TABLE IF NOT EXISTS helpdesk_tenant_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  external_tenant_key text NOT NULL UNIQUE,
  integration_status text NOT NULL DEFAULT 'not_connected' CHECK (integration_status IN ('not_connected','configured','verified','error','disabled')),
  base_url text,
  sso_mode text NOT NULL DEFAULT 'pending' CHECK (sso_mode IN ('pending','signed_token','oidc','disabled')),
  last_verified_at timestamptz,
  admin_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_feature_flags (
  id bigserial PRIMARY KEY,
  product text NOT NULL CHECK (product IN ('socialpilot_ai','helpdesk')),
  feature_key text NOT NULL,
  enabled_globally boolean NOT NULL DEFAULT false,
  rollout_percent integer NOT NULL DEFAULT 0 CHECK (rollout_percent BETWEEN 0 AND 100),
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(product,feature_key)
);

CREATE TABLE IF NOT EXISTS organization_feature_overrides (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product text NOT NULL CHECK (product IN ('socialpilot_ai','helpdesk')),
  feature_key text NOT NULL,
  enabled boolean NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,product,feature_key)
);

CREATE TABLE IF NOT EXISTS support_access_audit (
  id bigserial PRIMARY KEY,
  actor uuid NOT NULL REFERENCES users(id),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  reason text NOT NULL,
  access_started_at timestamptz NOT NULL DEFAULT now(),
  access_ended_at timestamptz,
  actions_json jsonb NOT NULL DEFAULT '[]'::jsonb
);

-- No free plans or trials: all subscriptions start pending and require payment/admin activation.
CREATE OR REPLACE FUNCTION maypilot_prevent_trial_subscription() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'trialing' THEN
    RAISE EXCEPTION 'MAYPILOT does not offer free trials';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS subscriptions_no_trial ON subscriptions;
CREATE TRIGGER subscriptions_no_trial BEFORE INSERT OR UPDATE ON subscriptions
FOR EACH ROW EXECUTE FUNCTION maypilot_prevent_trial_subscription();
