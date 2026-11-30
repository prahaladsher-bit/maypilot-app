-- Honest platform capability/readiness catalogue. This does NOT create connectors.
CREATE TABLE IF NOT EXISTS platform_registry (
  platform text PRIMARY KEY,
  display_name text NOT NULL,
  integration_status text NOT NULL CHECK (integration_status IN (
    'connector_implemented_not_verified',
    'api_integration_planned',
    'messaging_only',
    'partner_access_required'
  )),
  status_label text NOT NULL,
  detail text NOT NULL,
  publishing_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO platform_registry(platform, display_name, integration_status, status_label, detail, publishing_enabled) VALUES
('telegram','Telegram','connector_implemented_not_verified','Connector implemented · test required','Telegram Bot API connector exists in the MVP code. Live readiness is not claimed until real test-channel acceptance passes.',false),
('instagram','Instagram','api_integration_planned','API integration planned','Official Meta API publishing route; requires OAuth, eligible professional account, permissions and any required app review.',false),
('facebook','Facebook Pages','api_integration_planned','API integration planned','Official Meta Pages publishing route; requires OAuth, Page permissions and app review where applicable.',false),
('youtube','YouTube','api_integration_planned','API integration planned','YouTube Data API upload route; requires OAuth, channel permissions, quota and applicable API compliance checks.',false),
('linkedin','LinkedIn','api_integration_planned','API integration planned','Official LinkedIn API route; requires OAuth and approved product/member or organization permissions.',false),
('x','X','api_integration_planned','API integration planned','X API route; requires developer access, OAuth and an applicable API plan/limits.',false),
('threads','Threads','api_integration_planned','API integration planned','Official Threads API route; requires OAuth, supported permissions and app configuration.',false),
('pinterest','Pinterest','api_integration_planned','API integration planned','Pinterest API route; requires OAuth, approved app access and supported account permissions.',false),
('google_business_profile','Google Business Profile','api_integration_planned','API integration planned','Business Profile API route; requires eligible profile access and Google API approval/permissions.',false),
('whatsapp_business','WhatsApp Business','messaging_only','Business messaging only','Official WhatsApp Business APIs are for supported business messaging workflows; not a general social-feed scheduler.',false),
('snapchat','Snapchat','partner_access_required','Partner/API access required','Publishing access must be verified for the intended use case; no general connector is enabled.',false),
('reddit','Reddit','partner_access_required','API access / approval verify','OAuth/API use is subject to Reddit app rules, access and community-specific restrictions; not enabled.',false),
('sharechat','ShareChat','partner_access_required','Partner access required','A supported publishing partner/API arrangement must be confirmed before integration.',false),
('moj','Moj','partner_access_required','Partner access required','A supported publishing partner/API arrangement must be confirmed before integration.',false)
ON CONFLICT(platform) DO UPDATE SET
 display_name=EXCLUDED.display_name,
 integration_status=EXCLUDED.integration_status,
 status_label=EXCLUDED.status_label,
 detail=EXCLUDED.detail,
 publishing_enabled=EXCLUDED.publishing_enabled,
 updated_at=now();
