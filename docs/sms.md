# Advisory SMS

The backend can text Sakuna advisories (the MDRRMO's advisories and alerts) through one of two providers. **SMS is off
by default.** Until a provider is chosen with `SMS_PROVIDER` on a server, sending an advisory by SMS answers "no
provider configured" and nothing is sent or charged. The provider is the owner's decision; both work the same way in
the portal and both are tested with fakes only (no real message has been sent from this code yet).

Push notifications are not affected. Residents still get the in-app notice and, if advisory push is on, the push when
an advisory is published. With an SMS provider on, the portal's send form sends **SMS only**.

## The two options

| | Firebase + Twilio extension (`firebase-twilio`) | Semaphore (`semaphore`) |
|---|---|---|
| What it is | The Firebase extension "Send Messages with Twilio" (`twilio/send-message`). The backend writes one Firestore document per SMS; the extension sends it through Twilio. | A Philippine SMS gateway (semaphore.co). The backend calls its API directly. |
| Cost per 160-character part | Twilio listed about **US$0.24** (roughly ₱14) per segment to the Philippines at the time of writing; check twilio.com/en-us/sms/pricing/ph. Plus Firebase's Blaze plan (the extension costs about US$0.01 a month when idle). | About **₱0.50 to ₱0.60** per part at the time of writing; check semaphore.co. |
| Accounts needed | Firebase project on Blaze with a Firestore database; a Twilio account with an SMS-capable number or a Messaging Service. | A Semaphore account with credits. |
| Sender name | Twilio's sender: a Twilio number, or an alphanumeric sender ID (for example `MILAGROS`). Check Twilio's Philippines rules: an alphanumeric sender ID may need registration first. Set in the extension, not the backend. | A registered sender name (up to 11 letters, digits or spaces). Registration needs LGU documents and can take weeks; until then messages come from "SEMAPHORE", which some networks may block. |
| Secrets the backend holds | None new: it uses the Google credentials it already has (as for FCM push). Twilio's keys live in the extension. | The Semaphore API key. |
| Delivery report | The extension writes `delivery.state` (`PENDING`, `PROCESSING`, `SUCCESS`, `ERROR`) and `delivery.info.status` back to the document; read it in the Firestore console. | The message status (Queued, Pending, Sent, Failed, Refunded) is in the Semaphore dashboard. |
| Trial | A Twilio trial account can only text numbers verified in Twilio. | Test with a few credits. |

In both cases the portal's delivery log stops at `provider_accepted` (the provider took the message), never
"delivered".

## What sending does (both providers)

- Staff open a **published, currently approved** advisory in the portal, choose SMS and send. Each resident in the
  advisory's audience gets the advisory's **SMS text** (written and approved with the advisory) at the mobile number
  on their profile.
- Residents with no mobile number, or one that is not a PH mobile (09XX or +639XX), are skipped. The send result
  and the advisory's history say how many were skipped and why.
- Every attempt is in the advisory's delivery log: `provider_accepted` (with the provider's reference), `failed`
  (with the reason in plain words), or `unknown` (the provider did not answer clearly; check the provider before
  resending). A resident gets one SMS per advisory revision; the same attempt can never send twice, and retries go
  only to attempts the provider did not take.

## Cost protection (both providers)

- **Daily cap.** `SMS_DAILY_CAP` (default 500) is the most SMS parts sent in one day (Manila time) across all
  advisories. After it, nothing more is sent that day, and each attempt is `failed` with "Daily SMS limit reached".
  Sending the advisory again the next day, while it is still current, takes all of them up, and texts nobody twice.
  A text for the whole town needs this cap raised first: one part for each resident with a mobile number. The send form
  can say so beforehand: `GET /staff/alert-advisories/{id}/audience` gives the texts needed, the texts left today and the
  limit (`sms`), and the answer to a send says how many the limit is expected to stop (`over_daily_limit_count`).
- **Order.** All advisories share the one limit and the one pace. Texts of danger-level advisories go first, then those of
  the oldest advisory.
- **Pace.** A send goes out in batches in the background, to any number of residents. Semaphore takes 120 calls a minute,
  so at most 17 go out in each 10 seconds, about 100 a minute: 5,000 texts take about 50 minutes. Withdrawing the
  advisory stops the ones still waiting. If the sending job fails, another starts within a minute. If the sender loses
  access partway, the rest are cancelled, and a new send by someone with access takes them up.
- **Length.** Each part is 160 characters (153 per part when a message has more than one). One character outside the
  basic SMS alphabet (an emoji, curly quotes “ ”) makes the whole message 70 per part (67 when longer). An SMS text
  over 3 parts is refused before anything is sent. Keep advisory SMS text short and plain.
- Semaphore only: do not start an SMS text with the word **TEST**; Semaphore drops those messages. The backend refuses
  them.

## Setting up Firebase + Twilio

1. Put the Firebase project on the **Blaze** plan and create its **Firestore database** (if it has none).
2. Create a **Twilio account**. Get an SMS-capable Twilio number, or a Messaging Service with an alphanumeric sender ID
   (check Twilio's Philippines sender rules and registration time). A trial account can only text numbers you
   verified in Twilio.
3. Install the extension: `firebase ext:install twilio/send-message --project=<project-id>`. It asks for the Twilio
   Account SID, Auth Token, the phone number or Messaging Service SID, a Cloud Functions location (for example
   Hong Kong, `asia-east2`) and the **message documents collection**: choose `messages` (or another name and set
   `SMS_FIRESTORE_COLLECTION` to it). Twilio's keys stay in the extension (Firebase keeps the token in Secret Manager),
   never in the backend or the repository.
4. Make sure Firestore security rules **do not let apps write to that collection** (the backend's Admin access does
   not need a rule); otherwise anyone could send texts at the LGU's cost.
5. Give the backend's Google service account write access to Firestore (the "Cloud Datastore User" role) on that
   project. It is the same identity the backend uses for FCM push.
6. **Set on the staging server** (the host's settings; never in the repository):

   | Setting | Value |
   |---|---|
   | `SMS_PROVIDER` | `firebase-twilio` |
   | `FIREBASE_PROJECT_ID` | the project id (already set if FCM push is on) |
   | `SMS_FIRESTORE_COLLECTION` | the collection chosen at install; leave unset for `messages` |
   | `SMS_DAILY_CAP` | start with `5`; raise it (for example `500`) when ready |
   | Google credentials | as for FCM: the host's service account, or `GOOGLE_APPLICATION_CREDENTIALS` locally |

   The server refuses to start if `SMS_PROVIDER=firebase-twilio` is set without `FIREBASE_PROJECT_ID`.

## Setting up Semaphore

1. Sign up at semaphore.co with an LGU-controlled email and buy a small amount of credits.
2. Register a sender name (for example `MILAGROS`) in the Semaphore dashboard. Start early; it can take weeks. Until
   it is approved, leave `SEMAPHORE_SENDER_NAME` unset. A name Semaphore has not approved makes every message fail
   with "Semaphore refused the sender name".
3. Copy the API key from the Semaphore dashboard.
4. **Set on the staging server, the key as a secret** (the host's secret settings; never in the repository, a ticket
   or a chat):

   | Setting | Value |
   |---|---|
   | `SMS_PROVIDER` | `semaphore` |
   | `SEMAPHORE_API_KEY` | the API key (secret) |
   | `SEMAPHORE_SENDER_NAME` | the approved sender name, or unset until it is approved |
   | `SMS_DAILY_CAP` | start with `5`; raise it (for example `500`) when ready |

   The server refuses to start if `SMS_PROVIDER=semaphore` is set without `SEMAPHORE_API_KEY`. The key is never
   logged.

Phone numbers are never logged or shown in the delivery log, with either provider.

## Test with one number first

1. Keep `SMS_DAILY_CAP` at `5` and restart the server. In the portal, Sakuna › Advisories & alerts names the provider
   ("text messages go out through …"), and the send form offers SMS only.
2. Use a staging resident account whose profile mobile is a team member's own phone (a synthetic test account; never
   a real resident). With a Twilio trial, verify that number in Twilio first.
3. Make an advisory whose audience is a community with **only that account** in it. Write a short SMS text (not
   starting with "TEST"), have it reviewed, approved and published.
4. Send by SMS, then reload. Within a minute the delivery log shows `provider_accepted`, and the phone gets the text.
   Check the provider: the document's `delivery` field in the Firestore console, or the Semaphore dashboard.
5. Only then raise the cap and use real audiences.

## Turning it off

Set `SMS_PROVIDER=none` (or remove it) and restart. Sending by SMS then answers "no provider configured" and nothing
is sent. To stop spending at once without a restart: Semaphore, revoke the API key; Firebase + Twilio, uninstall or
pause the extension, or suspend the Twilio number.

## Limits

- Only registered residents with a mobile number on their profile can be texted. Reaching residents without an
  account needs an LGU contact list and a consent basis under the Data Privacy Act (an LGU and DPO decision).
- The developer notes are in `sms-handoff.md`.
