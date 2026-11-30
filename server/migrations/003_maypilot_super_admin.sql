-- MAYPILOT central ownership and product control layer.
ALTER TABLE users ADD COLUMN IF NOT EXISTS platform_role text NOT NULL DEFAULT 'customer';
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_platform_role_check CHECK (platform_role IN ('super_admin','platform_staff','customer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS admin_note text;

CREATE TABLE IF NOT EXISTS organization_entitlements (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product text NOT NULL CHECK (product IN ('socialpilot_ai','helpdesk')),
  enabled boolean NOT NULL DEFAULT false,
  plan_code text,
  limits_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, product)
);

CREATE TABLE IF NOT EXISTS platform_controls (
  platform text PRIMARY KEY REFERENCES platform_registry(platform) ON DELETE CASCADE,
  customer_connect_enabled boolean NOT NULL DEFAULT false,
  publishing_enabled boolean NOT NULL DEFAULT false,
  admin_note text,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_controls(platform,customer_connect_enabled,publishing_enabled,admin_note)
SELECT platform,false,false,'Disabled until connector and provider permissions are verified.' FROM platform_registry
ON CONFLICT(platform) DO NOTHING;

CREATE TABLE IF NOT EXISTS platform_settings (
  setting_key text PRIMARY KEY,
  setting_value jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_settings(setting_key,setting_value) VALUES
 ('global_publishing_paused','true'::jsonb),
 ('socialpilot_ai_enabled','true'::jsonb),
 ('helpdesk_enabled','false'::jsonb)
ON CONFLICT(setting_key) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_org_entitlements_org ON organization_entitlements(organization_id);
CREATE INDEX IF NOT EXISTS idx_orgs_status ON organizations(status);
ALTER TABLE platform_registry DROP CONSTRAINT IF EXISTS platform_registry_integration_status_check;
ALTER TABLE platform_registry ADD CONSTRAINT platform_registry_integration_status_check CHECK (integration_status IN (
 'connector_implemented_not_verified','connector_verified','api_integration_planned','messaging_only','partner_access_required'
));
INSERT INTO organization_entitlements(organization_id,product,enabled,plan_code)
SELECT id,'socialpilot_ai',true,'starter' FROM organizations
ON CONFLICT(organization_id,product) DO NOTHING;
INSERT INTO organization_entitlements(organization_id,product,enabled)
SELECT id,'helpdesk',false FROM organizations
ON CONFLICT(organization_id,product) DO NOTHING;
CREATE OR REPLACE FUNCTION maypilot_reject_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_logs_no_update ON audit_logs;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION maypilot_reject_audit_mutation();
