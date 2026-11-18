# SMS-ready handoff

> **BE-17 (18 Nov 2026): two SMS providers are connected, both off by default.** `SMS_PROVIDER=semaphore`
> (`src/adapters/alerts/semaphore.ts`) or `SMS_PROVIDER=firebase-twilio` (`src/adapters/alerts/firebase-twilio.ts`, the
> Firebase Send Messages with Twilio extension) selects the SMS channel's transport; the owner's guide is
> [sms.md](sms.md). Neither has a signed delivery callback, so `verifyReceipt` is unsupported and the delivery log stops
> at `provider_accepted`. The steps below are kept for another provider.

Deliverable 4 asks for an "SMS-ready handoff". The system is built to send advisories by SMS, but no SMS provider is
connected. Choosing one is a cost and vendor decision for the project owner. Without it, sending stays switched off and
says so (`503 ADVISORY_PROVIDER_UNAVAILABLE`); it never pretends a message went out. This note is what whoever connects
the provider needs.

## What already exists

| Piece | Where | State |
|---|---|---|
| Advisory SMS text, per advisory | `sms_text` on S04 advisories (`docs/be-s04-integration.md`) | Done. Staff write it, and review and approval cover it. |
| The sending port | `src/ports/alerts.ts` (`AlertTransport`) | Done: `send({ channel: 'push' \| 'sms', user_id, idempotency_key, text, advisory_id, content_revision })` and `verifyReceipt(...)`, plus byte limits. |
| Delivery queue, retries, receipts | `src/modules/alerts/delivery.ts` | Done. Attempts are stored, one worker wins per attempt, retries are safe, and signed delivery receipts are checked. |
| Test transport | `src/adapters/alerts/local-sandbox.ts` | Test only. Never configured by the runtime. |
| Default transport | `src/adapters/alerts/unavailable.ts` | What runs today. Sending answers 503. |
| Phone OTP for sign-in | `AuthProvider` (mock prints the code; Firebase phone auth sends its own SMS) | Separate from advisories. Not part of this handoff. |

## What connecting a provider takes

1. **The owner picks a provider and approves the cost.** It should be a Philippine-capable SMS aggregator with an
   HTTPS API and delivery-report callbacks. Record the decision in `docs/backend-sprint-plan.md` (item L5).
2. **Write `src/adapters/alerts/<provider>.ts` implementing `AlertTransport`.**
   - Give it its own `kind` (add it to the `kind` union in `src/ports/alerts.ts`).
   - In `send`, call the provider with the given `text`, passing `idempotency_key` as the provider's client reference
     if it accepts one. Return:
     - `provider_accepted` with the provider's message id as `provider_ref`;
     - or `failed` with `retry_safe` set **only** when the provider confirms nothing was sent (for example a 4xx
       validation error, or a timeout before the request was accepted). If in doubt, use `retry_safe: false`, because a
       duplicate emergency SMS is worse than a reported failure.
   - Set `maxSmsUtf8Bytes` to what the provider really accepts. The sandbox's 320 is synthetic. Plan for GSM-7 versus
     UCS-2: Filipino text with characters such as ñ may switch a message to UCS-2 at 70 characters per segment.
   - `verifyReceipt` must check the provider's real callback signature (or a shared-secret HMAC if the provider has
     no signing), with a constant-time compare and a freshness window. Never accept unsigned receipts.
   - `channel: 'push'` can stay unsupported in this adapter: push goes through FCM (`NOTIFY=fcm`).
3. **Let delivery use it.** `src/modules/alerts/delivery.ts` currently checks `transport.kind !== 'sandbox'` in three
   places, so it refuses anything but the test sandbox. Change those checks to "is not `unavailable`". Keep the 503
   when nothing is configured.
4. **Configuration.** Add the provider's settings to `src/config/env.ts` (for example `SMS_PROVIDER`, `SMS_API_KEY`,
   `SMS_SENDER_NAME`, `SMS_RECEIPT_SECRET`), and select the adapter in `src/container.ts` where `alertTransport` is
   chosen. Keys belong in the host's secrets, never in the repo.
5. **Sender name.** Registering a sender ID (for example the LGU's name) with the provider usually takes days and
   needs the LGU's documents. Start early. It is an LGU dependency.
6. **Tests.** Add a test like the sandbox tests with a fake HTTP server:
   - accepted, failed and timeout cases;
   - `retry_safe` choices;
   - receipt signature accepted, tampered and stale;
   - a replayed receipt changes nothing.

   Then run the full check. Do one real test send to a synthetic test number owned by the team before the pilot. Never
   send to real residents during testing.

## Who receives SMS

Delivery targets known registered accounts in the advisory's audience that have a mobile number and haven't turned
the channel off. Accounts without a number are skipped as `missing_phone`. Danger-level advisories still go to
residents who muted the channel; others are skipped as `preference_suppressed`. Residents who aren't
registered can't be reached from account data. Reaching them needs an LGU contact list and a consent basis under the
Data Privacy Act (RA 10173), which is an LGU and DPO decision.
