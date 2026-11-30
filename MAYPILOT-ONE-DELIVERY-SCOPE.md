# MAYPILOT — Unified Delivery Scope

## Product ownership
MAYPILOT is the parent multi-tenant SaaS. SocialPilot AI and Help Desk are product modules under one MAYPILOT identity, organization, entitlement and billing layer. Super Admin owns customer provisioning, plan catalogue, entitlements, global feature gates, platform publishing gates, usage visibility and audit controls.

## Included in the current engineering foundation
- Admin-created accounts only; no public signup.
- Super Admin/customer role boundary and organization/workspace isolation.
- SocialPilot AI MVP workflow: Brand Kit, Gemini caption generation, versioned drafts, approval, calendar, queue, Telegram connector.
- Publishing safety: global pause, platform gate, org entitlement checks, append-only audit, truthful published state.
- Platform capability registry for the agreed India-relevant services. Registry presence does not mean live connector availability.
- Commercial data model: configurable plans, subscriptions, payments, invoices and webhook event deduplication.
- Generic OAuth credential and OAuth state storage foundations. No third-party OAuth provider is active until provider-specific routes, app credentials, scopes and review are completed.
- Help Desk tenant-link/SSO bridge foundations. Existing live PHP Help Desk is not rebuilt or modified by this project.
- Feature flags and per-organization overrides.

## Platform publishing truth
- Telegram: only connector implemented in this codebase; it still needs real test-channel acceptance (5/5) and a one-week posting test.
- Instagram, Facebook Pages, YouTube, LinkedIn, X, Threads, Pinterest, Google Business Profile: official API integration candidates. Each requires its own developer app, OAuth, scopes, review, quotas and provider-specific implementation. Not live in this release.
- WhatsApp Business: official business messaging workflows only; not a generic social feed scheduler.
- Snapchat, Reddit, ShareChat, Moj: access/partner/approval feasibility required; not enabled.
- Never create a simulated publish route or show Published without provider confirmation and external post/message ID.

## What still needs external access or operational verification
1. Run npm installs/builds and migrations in a Windows/Docker environment with PostgreSQL and Redis.
2. Provide a user-owned Telegram test bot/channel; keep token in local `.env`, never in chat.
3. Complete Telegram 5/5 acceptance and seven-day real-post test.
4. Register MAYPILOT developer apps and obtain platform approvals one by one.
5. Configure Razorpay/Stripe merchant accounts, webhook signing secrets and tax/invoice details.
6. Obtain Help Desk deployment/API details and implement signed SSO/tenant routing against a staging copy; do not touch the live database.
7. Perform security review, tenant-isolation tests, backup/restore and load testing before production.

## No deployment without permission
Hosting is on hold. This package does not buy hosting, change DNS, deploy code, or modify the live Help Desk.
