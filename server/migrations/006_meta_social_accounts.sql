-- Enable per-workspace Meta Page and Instagram OAuth accounts.
ALTER TABLE social_accounts DROP CONSTRAINT IF EXISTS social_accounts_platform_check;
ALTER TABLE social_accounts ADD CONSTRAINT social_accounts_platform_check
  CHECK (platform IN ('telegram','facebook','instagram'));
CREATE INDEX IF NOT EXISTS idx_social_accounts_workspace_platform
  ON social_accounts(workspace_id,platform,status);
