# MAYPILOT — SocialPilot AI Telegram-first MVP

This is the working MVP codebase for the approved first build step. It is not a multi-platform publishing demo. The only connector implemented in this MVP is Telegram. The code does not modify the live Help Desk, the public website, or any live database.

## Product architecture
MAYPILOT is the parent SaaS platform. SocialPilot AI is the first customer-facing product module; Help Desk remains a separate existing application to be multi-tenant integrated in its later phase. The customer-facing SocialPilot AI workspace is not an independent SaaS: customer accounts, product entitlements, platform access and global publishing controls are owned by MAYPILOT Super Admin.

## Included
- Admin-provisioned email/password login; no public signup
- One workspace per account in this MVP
- Brand Kit (services, audience, tone, Hindi/Hinglish/English)
- Groq (default when its key is set) / Gemini caption generation; each AI call is recorded in `usage_events`
- Versioned content edits and approval tied to the exact version
- Calendar scheduling and BullMQ publishing queue
- Telegram Bot API connection; bot token encrypted at rest
- Telegram text and photo-by-existing-file_id publishing
- Pause-all control
- Platform readiness catalogue that distinguishes planned API integrations from partner-only access and WhatsApp messaging-only use
- MAYPILOT Super Admin console: customer creation/suspension, product entitlements, platform connection gates, publishing controls, global pause and audit trail
- Commercial foundations: configurable plan catalogue, subscriptions, payment transactions, invoices and payment-webhook deduplication tables
- Meta OAuth callback exchanges short-lived user tokens for long-lived user tokens before Page discovery; Page credentials are encrypted at rest and can still be revoked
- Meta webhook GET verification and POST signature validation/intake; event-specific subscriptions must be configured in Meta Dashboard
- Facebook Page feed publishing and Instagram image-feed publishing through the official Graph API worker; Instagram requires a public HTTPS image URL and caption <= 2,200 characters
- Meta client connection page and platform-aware composer; Meta connection/publishing gates remain off until admin enables them and real acceptance tests/app review pass
- LinkedIn OAuth (OpenID Connect + w_member_social), member profile discovery, encrypted token storage and REST Posts API text publishing; LinkedIn connection/publishing gates remain off until admin enables them and real acceptance tests pass
- Help Desk tenant-link and SSO bridge schema; live PHP Help Desk remains untouched
- Organization-level tenant isolation and SocialPilot AI entitlement checks on workspace/content routes

## Platform truth / publishing policy
- Telegram connector is implemented; it must pass real test-channel acceptance before being described as production-ready.
- Facebook Pages and Instagram OAuth, webhook intake and feed publishing code are implemented on this feature branch, but are not yet verified or enabled for production. Real test-account acceptance and applicable Meta app review are still required.
- LinkedIn OAuth and REST Posts API text publishing code are implemented, but are not yet verified or enabled for production. Real member-account acceptance is still required. Access tokens last 60 days; a refresh token (365 days) is stored when LinkedIn returns one, otherwise the member must reconnect.
- YouTube, X, Threads, Pinterest and Google Business Profile remain future official-API integrations.
- WhatsApp Business is messaging-only here, not a general feed scheduler.
- Snapchat, Reddit, ShareChat and Moj require access/approval or partner feasibility confirmation. They are not enabled.
- There is no simulated publishing route. A job is marked `published` only after the selected provider returns a successful external post ID. Ambiguous network outcomes are marked `ambiguous` and are not blindly retried.

## Stack
- Node.js 20+ / Express
- PostgreSQL 15+
- Redis 7+ / BullMQ
- React / Vite
- Google Gemini API (legacy caption provider)
- Groq API (caption generation, free tier)
- Telegram Bot API

## Local setup (Windows 11 / PowerShell)
1. Install Node.js 20+, PostgreSQL 15+ and Redis 7+. Docker Desktop can be used for PostgreSQL and Redis.
2. Copy `server/.env.example` to `server/.env`. Set a long random `SESSION_SECRET`, a base64 32-byte `TOKEN_ENCRYPTION_KEY`, `ADMIN_EMAIL`, a strong `ADMIN_PASSWORD`, and `GROQ_API_KEY` (caption generation; Gemini's `GEMINI_API_KEY` is the legacy fallback). Do not paste secrets into chat.
3. Create an empty PostgreSQL database named `maypilot_socialpilot`.
4. Run all SQL migrations in `server/migrations` in filename order (`001_` through the latest `009_` migration). The API migration script applies unapplied migrations in order.
5. In `server/`, run `npm install`, then `npm run migrate`, then `npm run seed-admin`. (The migration runner applies numbered SQL files in order and records them in `schema_migrations`.) This provisions the configured account as `super_admin`; do not share its password. Start the API with `npm run dev` and the worker in a second terminal with `npm run worker`.
6. In `client/`, run `npm install` and `npm run dev`. Open the Vite URL shown in the terminal.

## Super Admin controls
- Super Admin login is seeded by `ADMIN_EMAIL` and `ADMIN_PASSWORD` and is the only role allowed to call `/api/v1/admin/*`.
- Admin can create customer accounts (no public signup), suspend/reactivate organizations, grant/revoke SocialPilot AI and Help Desk entitlements, control each platform connection gate, set the global publishing pause and inspect append-only administrative audit events.
- Publishing remains globally paused by default. Telegram customer connection is also disabled by default until Super Admin enables the connection gate.
- Publishing cannot be enabled until the Telegram connector is explicitly marked verified after the 5/5 acceptance test. Other platform publishing cannot be enabled because those connectors are not implemented in this release.
- Customer accounts cannot access Super Admin endpoints. Organization suspension and product entitlement revocation block workspace/content access.
- Help Desk is not rebuilt or changed by this package. Its multi-tenant integration remains a later phase.

## Unified SaaS foundations
- Migration 004 adds plans, subscriptions, payment transactions, invoices, webhook event deduplication, generic OAuth credential/state storage, Help Desk tenant mapping/SSO bridge, product feature flags and support-access audit.
- These are database foundations, not completed Razorpay/Stripe OAuth or Help Desk SSO integrations. Those require provider credentials, webhook secrets and staging access.
- Read `MAYPILOT-ONE-DELIVERY-SCOPE.md` for the consolidated build boundary and external dependencies.


## Meta (Facebook Pages + Instagram) connector — feature branch only

The in-progress connector lives on `feature/meta-facebook-instagram-oauth`; it is not merged or deployed. Configure these server-only Render environment variables when the code is ready for staging:

- `META_APP_ID`: MAYPILOT Meta App ID.
- `META_APP_SECRET`: Meta App Secret. Keep it only in Render secrets; never commit it or paste it into chat.
- `META_GRAPH_API_VERSION`: a currently supported Meta Graph API version, e.g. replace `vXX.0` with the version selected for the app.
- `META_REDIRECT_URI`: `https://api.maypilot.com/api/v1/social/meta/callback`
- `META_LOGIN_CONFIG_ID`: optional Facebook Login for Business configuration ID, if the selected login configuration requires it.
- `META_WEBHOOK_VERIFY_TOKEN`: a private random string that must exactly match the token entered in Meta Webhooks configuration.

Add this exact OAuth Redirect URI in the Meta app's Facebook Login / Valid OAuth Redirect URIs:
`https://api.maypilot.com/api/v1/social/meta/callback`

The callback exchanges the short-lived user token for a long-lived user token before requesting Page access tokens. Page-token expiry must be checked from Meta's actual response/debug information; do not assume the user's 60-day expiry is the Page token expiry. The webhook endpoint is `GET/POST https://api.maypilot.com/api/v1/webhooks/meta`; POST requests are verified using `X-Hub-Signature-256`. Add only the webhook fields needed for the enabled Meta use cases.

Organic publishing still requires the separate Facebook Page and Instagram publishing worker, customer Connect UI, account-level verification, and real end-to-end acceptance tests. Do not enable platform connection/publishing gates or deploy this feature until those are complete. The Instagram API requires an eligible professional account linked to a Facebook Page for this Facebook Login route.

## Verification state
- Backend JavaScript syntax is checked during packaging.
- Database migration execution, dependency installation, browser production build and real Telegram test-channel publishing still need to be run in an environment with PostgreSQL, Redis, dependencies and a user-owned Telegram test channel.
- Photo publishing currently accepts an existing Telegram `file_id`; browser upload is not included.
- Telegram connection checks that the bot is an administrator with posting permission.
- BullMQ retries known failures after 1m and 5m (up to 3 total attempts). Network outcomes that may have succeeded remotely are marked ambiguous to avoid duplicate messages.

## Important
Do not buy hosting or deploy production until the 5/5 end-to-end test and 1-week real-post test pass. Never use the live Help Desk database or its credentials for this project.


## Meta / Facebook + Instagram setup (feature branch)

Set server-only Render API environment variables: `META_APP_ID`, `META_APP_SECRET`, `META_GRAPH_API_VERSION` (a currently supported version), `META_REDIRECT_URI`, `META_WEBHOOK_VERIFY_TOKEN`, and optionally `META_LOGIN_CONFIG_ID`. Never expose the App Secret or access tokens in Vite/client variables or commit their values.

Register this exact Valid OAuth Redirect URI in the Meta app: `https://api.maypilot.com/api/v1/social/meta/callback`. Configure webhook callback `https://api.maypilot.com/api/v1/webhooks/meta` and use the same random value in `META_WEBHOOK_VERIFY_TOKEN`. POST signatures are checked with the Meta App Secret. Subscribe only to the Page/Instagram fields required by the product.

The callback exchanges the authorization code for a short-lived user token, exchanges that for a long-lived user token, then retrieves Page tokens and linked Instagram professional accounts. Page tokens are encrypted at rest; they are not guaranteed permanent and can be revoked or invalidated. Reconnect when a credential is revoked.

Facebook Page publishing uses `/feed` text posts. Instagram image-feed publishing uses `/media` then `/media_publish` and requires a public HTTPS image URL. A job is marked published only after Meta returns a confirmed post/media ID. Meta webhook events are signature-verified and stored for later event-specific processing.

## LinkedIn connector

Set server-only Render API environment variables: `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI`, and `LINKEDIN_API_VERSION` (a dated YYYYMM version from the LinkedIn Marketing API versioning page; `202611` was the latest confirmed version, November 2026). Never expose the Client Secret or access tokens in Vite/client variables or commit their values.

In the LinkedIn Developer Portal, create an app (or use the MAYPILOT app) and enable these two products:

- `Sign In with LinkedIn using OpenID Connect` — grants the `openid`, `profile` and `email` scopes.
- `Share on LinkedIn` — grants the `w_member_social` scope for posting on behalf of the member.

Register this exact Authorized redirect URL in the app's Auth settings:
`https://api.maypilot.com/api/v1/social/linkedin/callback`

The callback exchanges the authorization code for an access token (60 days) and, when LinkedIn returns one, a refresh token (365 days); both are encrypted at rest. It then fetches the member profile from `GET https://api.linkedin.com/v2/userinfo` and stores the member as `urn:li:person:{sub}`. Access tokens are not permanent: when one expires, the member must reconnect (the publishing worker marks such jobs `needs_reauth`). Refresh-token availability depends on the app's approval status; reconnecting is the fallback.

LinkedIn member text publishing uses the REST Posts API (`POST https://api.linkedin.com/rest/posts`, headers `Linkedin-Version: {YYYYMM}` and `X-Restli-Protocol-Version: 2.0.0`), text-only, 3,000 characters maximum. A job is marked published only after LinkedIn returns HTTP 201 and the post URN in the `x-restli-id` response header. Do not enable the LinkedIn connection/publishing gates until a real member-account connect + publish + delete acceptance test passes.
## YouTube connector

Set server-only Render API environment variables: `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REDIRECT_URI`, and `YOUTUBE_PRIVACY_STATUS` (default `unlisted`). Never expose the Client Secret or access tokens in Vite/client variables or commit their values.

In Google Cloud, enable the YouTube Data API v3 and create an OAuth client (Web application) with scopes `https://www.googleapis.com/auth/youtube.upload` and `https://www.googleapis.com/auth/youtube.readonly`.

Register this exact Authorized redirect URI in Google Cloud > APIs & Services > Credentials:
`https://api.maypilot.com/api/v1/social/youtube/callback`

The callback exchanges the authorization code for an access token (1 hour) and a refresh token; both are encrypted at rest. It then fetches the channel from `GET https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true`. Access tokens last 1 hour, so the publishing worker refreshes them automatically via the stored refresh token (see `server/src/google.js`); if the OAuth consent screen is in Testing, refresh tokens expire after 7 days — publish the consent screen before real customer use.

YouTube publishing uses the resumable upload (`POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`, then `PUT` the video bytes to the session URI). A public HTTPS video URL is required — text-only posting does not exist on YouTube. Title ≤ 100 chars, description ≤ 5,000 bytes, `categoryId` `'22'` (People & Blogs). `privacyStatus` defaults to `unlisted` so the acceptance test does not go public; flip to `public` after the test passes. Uploads are free (100 uploads/day bucket since June 2026 — re-confirm in Cloud Console). Do not enable the YouTube connection/publishing gates until a real channel connect + publish + delete acceptance test passes.

## Threads connector

Set server-only Render API environment variables: `THREADS_CLIENT_ID`, `THREADS_CLIENT_SECRET`, and `THREADS_REDIRECT_URI`. Never expose the Client Secret or access tokens in Vite/client variables or commit their values.

In the Meta app MAYPILOT, add the Threads use case (the same app id/secret as the Meta app may be reused) with scopes `threads_basic` and `threads_content_publish`.

Register this exact redirect URI in the Meta app > Threads use case:
`https://api.maypilot.com/api/v1/social/threads/callback`

The callback exchanges the authorization code for a short-lived token (1 hour), then exchanges it for a long-lived token (60 days); both are encrypted at rest. It then fetches the profile from `GET https://graph.threads.net/v1.0/me`. Access tokens are not auto-refreshed in this MVP: when one expires, the member must reconnect (the publishing worker marks such jobs `needs_reauth`). Tester accounts work without App Review; publishing for other users needs App Review.

Threads publishing is two-step, like Instagram: create a container (`POST https://graph.threads.net/v1.0/{user-id}/threads`, `media_type=TEXT`, `text`), then publish it (`POST https://graph.threads.net/v1.0/{user-id}/threads_publish`, `creation_id`). Images use `media_type=IMAGE` with an `image_url`, polled until `FINISHED` before publishing. Text ≤ 500 chars; 250 API-published posts per rolling 24 hours per profile. Do not enable the Threads connection/publishing gates until a real profile connect + publish + delete acceptance test passes.

## Pinterest connector

Set server-only Render API environment variables: `PINTEREST_CLIENT_ID`, `PINTEREST_CLIENT_SECRET`, and `PINTEREST_REDIRECT_URI`. Never expose the Client Secret or access tokens in Vite/client variables or commit their values.

A Pinterest business account is required to register apps. Create an app with scopes `boards:read`, `boards:write`, `pins:read`, `pins:write`, `user_accounts:read`, and privacy policy URL `https://maypilot.com/privacy-policy`.

Register this exact redirect URI in the app > Redirect URIs:
`https://api.maypilot.com/api/v1/social/pinterest/callback`

The callback exchanges the authorization code for an access token (30 days) and a refresh token (60-day continuous token); both are encrypted at rest. It then fetches the account from `GET https://api.pinterest.com/v5/user_account` (username is used as the account id). Access tokens are not auto-refreshed in this MVP: when one expires, the member must reconnect (the publishing worker marks such jobs `needs_reauth`).

Pinterest publishing creates a Pin (`POST https://api.pinterest.com/v5/pins`, `{board_id, title, description, media_source:{source_type:'image_url', url}}`). Every Pin needs a board ID — Content Studio asks for it, and the Connect Pinterest page lists the account's boards so the ID can be copied. Title ≤ 100 chars, description ≤ 500 chars. Trial access is free and enough for the acceptance test (pins visible only to their creator); Standard access (public pins) needs a video of the OAuth flow later. Do not enable the Pinterest connection/publishing gates until a real account connect + publish + delete acceptance test passes.

## Google Business Profile connector

Set server-only Render API environment variables: `GBP_CLIENT_ID`, `GBP_CLIENT_SECRET`, and `GBP_REDIRECT_URI`. The same Google OAuth client as YouTube may be reused (same ID/secret). Never expose the Client Secret or access tokens in Vite/client variables or commit their values.

In Google Cloud, create an OAuth client (Web application) with scope `https://www.googleapis.com/auth/business.manage`. GBP API access is NOT automatic: Google reviews every project (the applicant must manage a Business Profile verified and active for 60+ days, with a website listed; apply via the GBP API contact form with the Cloud project number; approval shows as 300 QPM, 0 QPM means not approved; review can take up to ~14 days).

Register this exact Authorized redirect URI in Google Cloud > APIs & Services > Credentials:
`https://api.maypilot.com/api/v1/social/google_business_profile/callback`

The callback exchanges the authorization code for an access token (1 hour) and a refresh token; both are encrypted at rest. It then discovers accounts (`GET https://mybusinessaccountmanagement.googleapis.com/v1/accounts`) and locations (`GET https://mybusinessbusinessinformation.googleapis.com/v1/accounts/{accountId}/locations`), storing each location as one account. Access tokens last 1 hour, so the publishing worker refreshes them automatically via the stored refresh token (see `server/src/google.js`); the same 7-day Testing-mode refresh caveat as YouTube applies.

GBP publishing creates a STANDARD local post (`POST https://mybusiness.googleapis.com/v4/{locationName}/localPosts`, `{languageCode:'en', summary, topicType:'STANDARD', media:[{mediaFormat:'PHOTO', sourceUrl}]}` — media optional). Summary ≤ 1,500 chars; STANDARD posts stay visible ~7 days. The location must be verified and have Voice of Merchant for posts to appear. Do not enable the GBP connection/publishing gates until a real location connect + publish + delete acceptance test passes.
