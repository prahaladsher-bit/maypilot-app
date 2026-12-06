-- YouTube, Threads, Pinterest and Google Business Profile connectors (OAuth +
-- publishing). No new credential column is needed:
-- social_oauth_credentials.refresh_token_ciphertext already exists (004).
-- X (Twitter) is intentionally NOT added here: it is pay-per-use for new
-- developers, so it is deferred until later.
ALTER TABLE social_accounts DROP CONSTRAINT IF EXISTS social_accounts_platform_check;
ALTER TABLE social_accounts ADD CONSTRAINT social_accounts_platform_check
  CHECK (platform IN ('telegram','facebook','instagram','linkedin','youtube','threads','pinterest','google_business_profile'));
UPDATE platform_registry
SET integration_status='connector_implemented_not_verified',
    status_label='Connector implemented · acceptance test required',
    detail='YouTube OAuth (Google, youtube.upload) and resumable video upload are implemented. Keep connection/publishing disabled until real channel tests and Google verification are complete.',
    publishing_enabled=false,
    updated_at=now()
WHERE platform='youtube';
UPDATE platform_registry
SET integration_status='connector_implemented_not_verified',
    status_label='Connector implemented · acceptance test required',
    detail='Threads OAuth (threads_basic + threads_content_publish) and two-step container publishing are implemented. Keep connection/publishing disabled until real profile tests and App Review (for non-tester accounts) are complete.',
    publishing_enabled=false,
    updated_at=now()
WHERE platform='threads';
UPDATE platform_registry
SET integration_status='connector_implemented_not_verified',
    status_label='Connector implemented · acceptance test required',
    detail='Pinterest OAuth (API v5) and pin publishing are implemented. Keep connection/publishing disabled until real account tests pass. Trial access pins are visible only to their creator; Standard access is needed for public pins.',
    publishing_enabled=false,
    updated_at=now()
WHERE platform='pinterest';
UPDATE platform_registry
SET integration_status='connector_implemented_not_verified',
    status_label='Connector implemented · acceptance test required',
    detail='Google Business Profile OAuth (business.manage) and local-post publishing are implemented. Keep connection/publishing disabled until real location tests and Google GBP API approval are complete.',
    publishing_enabled=false,
    updated_at=now()
WHERE platform='google_business_profile';
