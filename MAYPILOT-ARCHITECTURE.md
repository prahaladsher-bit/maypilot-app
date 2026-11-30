# MAYPILOT — Central Platform Ownership

## Ownership model
- MAYPILOT is the parent SaaS and owns authentication, customer organizations, product entitlements, platform access gates, publishing kill switch, usage records and audit trail.
- SocialPilot AI is the first customer-facing product module inside MAYPILOT. It is not a separate independent SaaS account system.
- Help Desk remains the existing application and is not rebuilt here. Its tenant-aware connection is a later phase.
- Customers own their social accounts. MAYPILOT only stores credentials/tokens supplied through authorized platform flows and acts within granted scopes.

## Roles
- `super_admin`: MAYPILOT operator; only role allowed to call `/api/v1/admin/*`.
- `platform_staff`: reserved for delegated internal operations; not yet granted Super Admin endpoints.
- `customer`: customer account, scoped to their own organization/workspace.
- Workspace roles remain `owner`, `admin`, `editor` in `workspace_members`.

## Central controls
- Customer provisioning: Super Admin creates the customer owner, organization and initial workspace. No public signup.
- Customer status: active/suspended.
- Product entitlement: SocialPilot AI and Help Desk independently enabled/disabled per organization, with plan code and JSON limits.
- Platform connection gate: per platform, Super Admin may allow/disallow customer connection.
- Platform publishing gate: separate from connection. Publishing can only be enabled after a connector is marked verified; only Telegram has a connector in this release.
- Global publishing pause: defaults to true. Worker checks it independently before sending.
- Audit: administrative changes are written to `audit_logs`.

## Truthful platform state
- Telegram connector is implemented but not verified until the real 5/5 acceptance test is completed and recorded.
- Instagram, Facebook Pages, YouTube, LinkedIn, X, Threads, Pinterest and Google Business Profile are planned official API integrations; they are not connected/publishable here.
- WhatsApp Business is messaging-only, not a general feed scheduler.
- Snapchat, Reddit, ShareChat and Moj require access/approval/partner feasibility.
- `Published` is only written by the worker after the Telegram API returns success and a Telegram message ID.

## Muse-hosted SocialPilot AI
The Muse-hosted app could not be source-merged because its project source/export is not available in this workspace. The current app is being implemented against the approved Final Build Spec and the supplied SocialPilot developer handoff (design and workflow references). A supported source export or documented API access is needed for direct code-level integration with the Muse-hosted instance. No claim is made that Muse's internal code has been imported.

## Current admin API
- `GET /api/v1/admin/overview`
- `GET /api/v1/admin/customers`
- `POST /api/v1/admin/customers`
- `PATCH /api/v1/admin/customers/:id/status`
- `PUT /api/v1/admin/customers/:id/entitlements/:product`
- `GET /api/v1/admin/platform-controls`
- `PUT /api/v1/admin/platform-controls/:platform`
- `POST /api/v1/admin/platforms/telegram/verify`
- `PUT /api/v1/admin/settings/global-publishing`
- `GET /api/v1/admin/audit`

All admin routes require an authenticated user whose `platform_role` is `super_admin`.
