# K-Tech webhook

Endpoint: `POST https://<your-backend-domain>/api/webhooks/ktech`
Readiness check (browser): `GET https://<your-backend-domain>/api/webhooks/ktech`

The legacy callback paths `/webhooks/mdl`, `/webhooks/major-data-link`, `/mld/webooks`, and `/mld/webhooks` are also routed to the same receiver.

## Setup
1. In each K-Tech partner account that sends async results, set the **callback URL** to the same endpoint above.
2. If the two partner accounts have separate webhook secrets, copy the NIMC Aggregator account's secret to Railway variable `NIMC_AGGREGATOR_WEBHOOK_SECRET` and the K-Tech Verifications account's secret to `KTECH_VERIFICATIONS_WEBHOOK_SECRET`. Both accounts use the same callback URL. The receiver verifies each callback against the matching account secret. Existing service-level variables (`KTECH_PERSONALIZATION_WEBHOOK_SECRET`, `KTECH_ASYNC_WEBHOOK_SECRET`, `KTECH_NIN_WEBHOOK_SECRET`, `KTECH_BVN_WEBHOOK_SECRET`, `KTECH_VTU_WEBHOOK_SECRET`) and the legacy `KTECH_WEBHOOK_SECRET` remain supported.
3. Redeploy the backend after adding the variables.
4. Open the GET URL in a browser. `configured_accounts` lists which account secrets are loaded; `ready` must be `true`.
5. Use **send test webhook** from each K-Tech account dashboard and confirm Railway logs show the matching `verifiedAccount` and a 200 response.

## What the server answers
| Status | Meaning |
| ------ | ------- |
| 200 | Accepted (test event, ticket settled, or an event we deliberately ignore) |
| 401 | Signature / secret did not match any configured account secret |
| 503 | No K-Tech webhook secret is set on the server |
| 500 | We failed while processing a valid event - K-Tech should retry |

Check the Railway logs for lines starting with `[ktech-webhook]`:
* `rejected - signature check failed` lists which header NAMES arrived (never values).
* `received ... verifiedAccount ... verifiedBy` confirms which configured account secret and signing scheme matched.

## Signature schemes accepted
K-Tech's partner docs are behind a login, so the receiver accepts the common schemes
(always requiring the shared secret): HMAC-SHA256 of the raw body (hex/base64, optional
`sha256=`), HMAC-SHA256 of `timestamp.body` (including K-Tech sender headers `X-MDL-Signature` + `X-MDL-Timestamp`), `t=...,v1=...` headers, or the secret sent in
`X-Webhook-Secret` / `Authorization: Bearer`. See `src/lib/webhook-signature.ts`.

## Ticket events
For async services (NIN validation, personalization, IPE clearance) a payload carrying
`ticket_id` + `status` settles the matching PENDING transaction: `success` marks it done,
`failed` applies the service's refund policy. Unknown statuses are never treated as failures.
The result message is saved with the ticket, shown in Recent Requests and the dashboard
notification, and included in the completion email. If K-Tech sends a message without a
PDF or URL, a confirmation slip is generated in My Deliveries.
