CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 email text NOT NULL UNIQUE,
 password_hash text NOT NULL,
 full_name text NOT NULL,
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE organizations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL,
 owner_user_id uuid NOT NULL REFERENCES users(id),
 status text NOT NULL DEFAULT 'active'
);
CREATE TABLE workspaces (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES organizations(id),
 name text NOT NULL,
 timezone text NOT NULL DEFAULT 'Asia/Kolkata',
 paused boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'active',
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE workspace_members (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 role text NOT NULL CHECK (role IN ('owner','admin','editor')),
 status text NOT NULL DEFAULT 'active',
 UNIQUE(workspace_id,user_id)
);
CREATE TABLE brands (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
 name text NOT NULL DEFAULT '',
 website text,
 services text NOT NULL DEFAULT '',
 voice text NOT NULL DEFAULT 'Professional and helpful',
 audience text NOT NULL DEFAULT '',
 language text NOT NULL DEFAULT 'Hinglish' CHECK(language IN ('Hindi','Hinglish','English')),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE social_accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 platform text NOT NULL CHECK(platform='telegram'),
 external_account_id text NOT NULL,
 display_name text NOT NULL,
 status text NOT NULL DEFAULT 'active',
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(workspace_id,platform,external_account_id)
);
CREATE TABLE social_credentials (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 social_account_id uuid NOT NULL UNIQUE REFERENCES social_accounts(id) ON DELETE CASCADE,
 encrypted_bot_token text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE content_items (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 content_type text NOT NULL DEFAULT 'post',
 brief text NOT NULL,
 status text NOT NULL DEFAULT 'draft',
 created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE content_variants (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 content_item_id uuid NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
 platform text NOT NULL DEFAULT 'telegram',
 caption text NOT NULL,
 format text NOT NULL DEFAULT 'text' CHECK(format IN ('text','photo')),
 payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE content_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 content_variant_id uuid NOT NULL REFERENCES content_variants(id) ON DELETE CASCADE,
 version_no integer NOT NULL,
 caption text NOT NULL,
 edited_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(content_variant_id,version_no)
);
CREATE TABLE approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 content_variant_id uuid NOT NULL REFERENCES content_variants(id) ON DELETE CASCADE,
 version_no integer NOT NULL,
 approver_id uuid NOT NULL REFERENCES users(id),
 status text NOT NULL CHECK(status IN ('approved','rejected')),
 comment text,
 decided_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(content_variant_id,version_no)
);
CREATE TABLE calendar_entries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 content_variant_id uuid NOT NULL REFERENCES content_variants(id) ON DELETE CASCADE,
 version_no integer NOT NULL,
 scheduled_at timestamptz NOT NULL,
 timezone text NOT NULL DEFAULT 'Asia/Kolkata',
 status text NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','queued','cancelled','published','failed'))
);
CREATE TABLE publishing_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 calendar_entry_id uuid NOT NULL UNIQUE REFERENCES calendar_entries(id) ON DELETE CASCADE,
 platform text NOT NULL DEFAULT 'telegram',
 idempotency_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 attempts integer NOT NULL DEFAULT 0,
 status text NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','queued','publishing','published','failed','needs_reauth','cancelled','paused','ambiguous')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE publishing_logs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 publishing_job_id uuid NOT NULL REFERENCES publishing_jobs(id) ON DELETE CASCADE,
 response_summary text,
 external_post_id text,
 error_code text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform_capabilities (
 platform text NOT NULL,
 format text NOT NULL,
 max_chars integer NOT NULL,
 supports_photo boolean NOT NULL DEFAULT false,
 notes text,
 PRIMARY KEY(platform,format)
);
INSERT INTO platform_capabilities(platform,format,max_chars,supports_photo,notes) VALUES
 ('telegram','text',4096,false,'Telegram Bot API sendMessage text limit'),
 ('telegram','photo',1024,true,'Telegram sendPhoto caption limit');

CREATE TABLE usage_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES organizations(id),
 workspace_id uuid NOT NULL REFERENCES workspaces(id),
 provider text NOT NULL,
 model text NOT NULL,
 input_units integer,
 output_units integer,
 cost_inr numeric(12,6),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_logs (
 id bigserial PRIMARY KEY,
 actor uuid REFERENCES users(id),
 action text NOT NULL,
 target_type text NOT NULL,
 target_id text,
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE publish_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 publishing_job_id uuid NOT NULL REFERENCES publishing_jobs(id),
 attempt_no integer NOT NULL,
 state text NOT NULL CHECK(state IN ('started','confirmed','failed','ambiguous')),
 started_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 UNIQUE(publishing_job_id,attempt_no)
);
CREATE INDEX idx_workspace_members_user ON workspace_members(user_id);
CREATE INDEX idx_content_items_workspace ON content_items(workspace_id,created_at DESC);
CREATE INDEX idx_calendar_due ON calendar_entries(status,scheduled_at);
CREATE INDEX idx_jobs_status ON publishing_jobs(status,created_at);
