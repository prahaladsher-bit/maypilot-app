# MAYPILOT billing provider setup

Billing endpoints are implemented server-side. Never expose provider secret keys in Vite/client variables or commit them to Git.

## Required server environment

### Razorpay (India)
- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`
- `BILLING_LEGAL_NAME`, `BILLING_SELLER_GSTIN`, `BILLING_SELLER_ADDRESS`, `BILLING_SELLER_EMAIL`
- `BILLING_GST_RATE_PERCENT` (set only after confirming the applicable rate with your tax adviser; defaults to 18% only when a seller GSTIN is configured)
- One provider Plan ID for every active catalogue combination, named `RAZORPAY_PLAN_<PLAN_CODE>_<MONTHLY|YEARLY>` (for example `RAZORPAY_PLAN_STARTER_MONTHLY`). Create recurring plans in Razorpay first, matching the INR catalogue amount and interval.

Webhook URL: `https://<API-HOST>/api/v1/billing/webhooks/razorpay`

Subscribe to subscription authenticated/activated/charged/cancelled/halted/completed and payment captured/failed events. Razorpay signs the raw request body using the webhook secret.

### Stripe (international)
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- A Stripe recurring Price ID for each product/plan/interval, named `STRIPE_PRICE_<PRODUCT>_<PLAN_CODE>_<MONTHLY|YEARLY>` (for example `STRIPE_PRICE_SOCIALPILOT_AI_STARTER_MONTHLY`). Prices must use the catalogue currency and amount.

Webhook URL: `https://<API-HOST>/api/v1/billing/webhooks/stripe`

Subscribe to `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, and `invoice.payment_failed`.

### GST invoice profile
Customers can save their legal name, GSTIN (optional for unregistered customers), full billing address, Indian state code and billing email using `PUT /api/v1/billing/profile` with `workspaceId`, `legalName`, `gstin`, `billingAddress`, `stateCode`, and `billingEmail`. The seller legal/GST details are server-side environment values. Invoice snapshots are immutable after issue.

GST is split into CGST + SGST when seller and buyer state codes match; otherwise it is shown as IGST. Confirm tax registration, rate, place-of-supply and invoice wording with a qualified Indian tax professional before issuing production invoices. The generated PDF is a basic computer-generated invoice, not a CA-certified tax document.

## API
- `GET /api/v1/billing/plans`
- `POST /api/v1/billing/subscriptions` (workspaceId, product, planCode, billingInterval, provider)
- `GET /api/v1/billing/subscriptions`
- `POST /api/v1/billing/subscriptions/:id/change-plan`
- `POST /api/v1/billing/subscriptions/:id/cancel`
- `GET /api/v1/billing/payments`
- `GET /api/v1/billing/invoices`
- `GET /api/v1/billing/invoices/:id/pdf`
- `GET /api/v1/billing/profile`
- `PUT /api/v1/billing/profile`

All customer billing routes require an authenticated workspace owner/admin for write actions. Webhooks are unauthenticated at the session layer but require valid provider signatures. Configure secrets in the hosting dashboard only after review; no Render environment values are changed by this repository update.

## Operational caveats
- Razorpay plan changes call the documented subscription update endpoint and default to `scheduleChangeAt: cycle_end`; callers may explicitly request `now`. Razorpay account/payment-method restrictions can still reject plan changes, so provider responses must be tested in sandbox.
- Stripe plan changes use provider proration.
- PDF invoices are generated from immutable invoice snapshots. The seller GST identity/address/rate and customer billing profile must be configured before production invoicing.
- Provider sandbox/live end-to-end tests require the account keys, configured provider plan/price IDs, webhook secrets, and a test organization. Do not mark billing live until those tests pass.
