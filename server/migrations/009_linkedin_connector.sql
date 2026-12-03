-- LinkedIn member connector: OAuth (OpenID Connect + w_member_social) and
-- REST Posts API text publishing. No new credential column is needed:
-- social_oauth_credentials.refresh_token_ciphertext already exists (004).
ALTER TABLE social_accounts DROP CONSTRAINT IF EXISTS social_accounts_platform_check;
ALTER TABLE social_accounts ADD CONSTRAINT social_accounts_platform_check
  CHECK (platform IN ('telegram','facebook','instagram','linkedin'));
CREATE INDEX IF NOT EXISTS idx_social_accounts_workspace_platform
  ON social_accounts(workspace_id,platform,status);
UPDATE platform_registry
SET integration_status='connector_implemented_not_verified',
    status_label='Connector implemented · acceptance test required',
    detail='LinkedIn OAuth (OpenID Connect + w_member_social), member userinfo, encrypted token storage and REST Posts API text publishing are implemented. Keep connection/publishing disabled until real account tests and LinkedIn product access are complete.',
    publishing_enabled=false,
    updated_at=now()
WHERE platform='linkedin';
