# MAYPILOT billing provider setup

Billing endpoints are implemented server-side. Never expose provider secret keys in Vite/client variables or commit them to Git.

## Required server environment

### Razorpay (India)
- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`
- One provider Plan ID for every active catalogue combination, named `RAZORPAY_PLAN_<PLAN_CODE>_<MONTHLY|YEARLY>` (for example `RAZORPAY_PLAN_STARTER_MONTHLY`). Create recurring plans in Razorpay first, matching the INR catalogue amount and interval.

Webhook URL: `https://<API-HOST>/api/v1/billing/webhooks/razorpay`

Subscribe to subscription authenticated/activated/charged/cancelled/halted/completed and payment captured/failed events. Razorpay signs the raw request body using the webhook secret.

### Stripe (international)
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- A Stripe recurring Price ID for each product/plan/interval, named `STRIPE_PRICE_<PRODUCT>_<PLAN_CODE>_<MONTHLY|YEARLY>` (for example `STRIPE_PRICE_SOCIALPILOT_AI_STARTER_MONTHLY`). Prices must use the catalogue currency and amount.

Webhook URL: `https://<API-HOST>/api/v1/billing/webhooks/stripe`

Subscribe to `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, and `invoice.payment_failed`.

## API
- `GET /api/v1/billing/plans`
- `POST /api/v1/billing/subscriptions` (workspaceId, product, planCode, billingInterval, provider)
- `GET /api/v1/billing/subscriptions`
- `POST /api/v1/billing/subscriptions/:id/change-plan`
- `POST /api/v1/billing/subscriptions/:id/cancel`
- `GET /api/v1/billing/payments`
- `GET /api/v1/billing/invoices`

All customer billing routes require an authenticated workspace owner/admin for write actions. Webhooks are unauthenticated at the session layer but require valid provider signatures. Configure secrets in the hosting dashboard only after review; no Render environment values are changed by this repository update.

## Operational caveats
- Razorpay plan changes are deliberately not performed in-place; the API returns a conflict and asks the customer to create a replacement subscription, avoiding an unsafe implicit proration.
- Stripe plan changes use provider proration.
- Invoice rows are records, not downloadable tax-compliant PDF invoices. GST configuration, legal invoice fields, and PDF rendering need business/tax details before production invoicing.
- Provider sandbox/live end-to-end tests require the account keys, configured provider plan/price IDs, webhook secrets, and a test organization. Do not mark billing live until those tests pass.
