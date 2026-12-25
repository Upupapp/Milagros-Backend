# Resident case-update notices (P1-PRE-04)

**Status: the command (incident report), relief and Tulong/Dokyu fee notices are ON by owner rulings of 18 Nov 2026.
The family evacuation notices are OFF (not decided, Q-06) and their wording is a draft.**

Trace: Roadmap P1-PRE-04, P1-MDR-01, P1-MSW-03 · Gap IG-39 · Reqs MDR-05, MSW-18, PLT-05, PLT-06 · Open Q-06 (which events,
channel, wording), Q-05 (status labels).

## How it works
1. A service emits a domain event in the same unit of work as the change. The event carries the resident's `user_id`:
   - `command.phase_changed`: `command/cases.ts` `mutate` and `command/admission.ts` admission confirm, which moves
     closure_review back to responding. Both emit only when the phase really changes on a resident-owned report.
     From `mutate` the payload also carries `outcome` while a not-actionable or duplicate review stands (11 Dec 2026).
   - `command.review_recorded`: `command/cases.ts` `mutate`, when a review newly finds the report not actionable or a
     duplicate (E2E 10 Dec 2026), in place of a phase notice.
   - `command.responders_arrived`: `command/cases.ts` `mutate`, when staff record the response action `arrived` for the
     first time since the current dispatch (11 Dec 2026), in place of a phase notice when it is also the first response.
   - `relief.tracking_changed`: the relief decision (`relief-coverage/decision.ts`) and every physical write
     (`relief-physical/service.ts`).
   - `evacuation.family_changed`: the family registry, from evacuees `register`. That function serves both the
     portal's `POST /staff/evacuation-families` and the normal-arrival registry, so it emits once either way. Also
     normal arrival, transfer reserve, cancel, depart and receive, and checkout. Staff-only drafts and confirmations
     emit nothing.
   - `request.fee_assessed`: `requests/staff.ts` `assessFee`, each time an office sets or corrects an assessed fee on a resident's request (E2E2-07). Walk-in requests with no resident account emit nothing.
2. `wiring/domain-handlers.ts` maps the event to a registry key (`notifications/case-notices.ts`). If that key is enabled,
   it writes the inbox row through the existing Notifier. That gives push where the preferences allow it, muted when the
   Requests channel is off, quiet hours, templates by `kind`, and dedupe per event. A retried job or a replayed command
   never writes a second row.
3. Enabled keys live in the `system_settings` row `resident_case_notices` = `{"enabled": [...]}`. No row means
   nothing is sent. Unknown keys are ignored. No env var is involved.
   - Owner rulings turn notices on without a manual step (`notifications/case-notice-rulings.ts`, the same pattern
     as `access/role-rulings.ts`). Once per environment, at boot after the reference seed (and in `npm run seed`),
     a ruling adds its keys to the list. It never removes a key an administrator listed. The setting row
     `case_notice_ruling_<id>` records that it ran, with audit row `settings.case_notice_ruling_<id>.apply`, so a
     later boot changes nothing, and a notice turned off afterwards stays off.
   - Ruling `command_phase_notices` (owner, 18 Nov 2026: "Yes, residents should get a notification when their
     incident report changes status") adds every `command.*` key.
   - Ruling `fee_and_relief_notices` (owner, 18 Nov 2026: turn on the Tulong fee notice and the relief notices too,
     keep family evacuation off) adds every `relief.*` key and `request.fee_assessed`. It is a ruling of its own, so an
     environment where `command_phase_notices` already ran still gets these once, and one turned off afterwards stays off.
   - Ruling `command_review_outcome_notice` (E2E 10 Dec 2026, under the owner's ruling of 18 Nov 2026) adds
     `command.review_outcome`; ruling `command_arrival_notice` (decided 11 Dec 2026 by the team on the owner's behalf)
     adds `command.responders_arrived`. Each is its own ruling for the same reason.
   - Every real change leaves one audit row, `settings.resident_case_notices.update`, with the system as actor and
     the before and after lists. The script has no HTTP request, so the row is written directly rather than through
     `appendAudit`, which needs a request.
4. **The on/off check runs when a notice is delivered, not when its event is emitted.** The background loop
   delivers outbox events shortly after they commit. An event emitted while its notice was off, but delivered after
   the notice was turned on (for example a backlog after the worker was stopped), **is sent**. One delivered after
   the notice was turned off is not sent.
5. **The registry keys come from the services' own schemas.** These are the command `Phase`, the relief decision
   and physical `Kind`, and the normal arrival, transfer and checkout kinds. Adding a kind to a schema fails the
   typecheck until it has an entry here. `test/unit/case-notices.test.ts` also checks that every emitted change maps
   to a key, and that no key is dead.

```sh
npx tsx scripts/case-notices.ts                       # list every notice, its draft wording, on/off
npx tsx scripts/case-notices.ts --enable command.validated,relief.approve
npx tsx scripts/case-notices.ts --off
```

Enable a notice only after the owner approves it (Q-06), or in a throwaway test backend. `--enable` replaces the
list, so name the command keys too, or they go off.

## Inbox row
- `category` is `requests` (draft channel, Q-06). `level` is `info`.
- `kind` is `case.<key>`, for example `case.command.validated`.
- `data.notice` is `<key>`.
- The mobile app routes on `deep_link`, then falls back to the `case.<area>.` kind.
- `request.fee_assessed` also carries `data.service` (`dokyu` or `tulong`), as every request notice does (BE-15), so the
  app labels it Dokyu or Tulong.

## Wording (BE-22, owner, 18 Nov 2026)

Every title names the record and what changed; every body is one plain sentence on what it means and what to do next.
Nothing is said that the record does not hold (a request records no payment deadline; a relief request no claim time or
place), and a status word is used only where the app has that label.

- **Incident reports**: title `Incident report <ref> · <status>`, the app's chip label (`commandPhaseStatus`). The body
  is the line the app shows under that chip (`commandPhaseStep`, mirrored as `COMMAND_PHASE_STEP`), so the notice and the
  report screen say the same thing. The one exception is Submitted: its notice is sent only when a report goes back to it
  (filing a report is not a phase change), so it says "Your report is back in the MDRRMO queue for another look." while
  the app's line under Submitted also fits a new report. A Processing notice adds, on its own line, the message the staff
  wrote for the resident with that update (`public_message`, the public update the resident already sees; at most 500
  characters, never a default line). Titles stay under 120 characters; a body over 1,500 bytes is cut for push only
  (`pushBody`), the inbox keeps it whole.
- **Fee**: title `Fee to pay · <reference>` (or `Fee changed · <reference>`); body `<service>: the fee is ₱<amount>. Open
  the request to see how to pay.` (`the fee is now` on a correction). It opens the request, where the app shows the fee
  and payment.
- **Relief**: relief stages have no app_status label, so no status word. Title `Relief request, <program>: <what
  changed>` (`Relief request: …` when the request names no program; a relief request has no reference number). The words
  follow the app's relief tracking ("supplies", "held", "being handed out"). It opens relief tracking on that request.

## Q-06 ruling for advisories (owner, 12 Nov 2026)

The advisory part of Q-06 is decided (BE-04): an S04 advisory's resident notice carries the advisory's own title and
body, and danger-level advisories push too, as Emergency, whenever the `advisory_push` switch is on. See
`src/modules/alerts/push.ts`.

## Q-06 ruling for incident reports (owner, 18 Nov 2026)

"Yes, residents should get a notification when their incident report changes status." Every `command.*` notice is on
(ruling `command_phase_notices`). One notice per phase change, in the Requests channel of the resident's inbox, pushed
where the resident's preferences allow. The title is the reference and the app's status label for the new phase; the
body is the plain line the app shows under that label (mobile `commandPhaseStatus` and `commandPhaseStep`; wording of
18 Nov 2026, above).

Also decided that day: closure review shows **Under Verification**, not Under Review, so the resident does not see
Under Review twice (after validation and during the head's closure review). The app, this mirror and the notice use the
same label.

## Incident report notices: decisions of 11 Dec 2026 (the team, on the owner's behalf)

The owner delegated the follow-ups of the end-to-end test of 10-11 Dec 2026. Decided 11 Dec 2026 by the team on the
owner's behalf:
- **Under Verification carries the staff's message.** The "Update the resident sees" text staff type when they propose
  closure is added on its own line, as on a Processing notice. It was left out.
- **A report closed after a not-actionable or duplicate review says so.** The Completed notice reads `Your report is
  closed. Staff found nothing a response team could act on, so no team was sent. Thank you for reporting.` or `Your
  report is closed. Staff found it is about an incident already reported, and it is followed up with that report. Thank
  you for reporting.` instead of the stock line.
- **Responders arriving is a notice** (ruling `command_arrival_notice`): `Responders have arrived at the reported
  location.` with the Processing label, once per dispatch, for the resident who sent the SOS or report. When the arrival
  is also the first response it replaces the Processing notice (its title already says Processing), so the resident gets
  one notice, not two. No notice for the other response updates (en route, helping, an update, …), to avoid noise.

## Q-06 ruling for fee and relief notices (owner, 18 Nov 2026)

"Turn on the Tulong fee notice and the relief notices too (keep family evacuation notices off)." Every `relief.*`
notice and `request.fee_assessed` are on (ruling `fee_and_relief_notices`). The family evacuation notices are the one
part of Q-06 still open (off).

## The list
Status words come only from `app_status.dart` labels (Q-05). Command phases use the mobile `commandPhaseStatus`
mapping and `commandPhaseStep` line. Relief and evacuation stages have no label, so their notices carry no status word.
On: every `command.*`, `relief.*` key and `request.fee_assessed` (owner, 18 Nov 2026). Off: the `evacuation.*` keys
(Q-06 open; their wording is a draft).

| Key | When | Title / body | Opens |
|---|---|---|---|
| `command.received` (on) | Report goes back to Submitted (edited, returned or reopened) | `Incident report <ref> · Submitted` / `Your report is back in the MDRRMO queue for another look.` | `milagros://command-reports/<case id>` → the report (RemoteIncidentReportsScreen) |
| `command.validated` (on) | Staff validate (or cancel a dispatch) | `… · Under Review` / `The MDRRMO has checked your report and is reviewing it.` (a dispatch cancelled before the team started: `The team assigned to your report was called back, so no team is on the way now. The MDRRMO is looking at your report again.`, 25 Dec 2026; the report's progress says the same) | same |
| `command.dispatched` (on) | Staff dispatch resources | `… · Assigned` / `A response team has been assigned to your report.` | same |
| `command.responding` (on) | First response update (or a closure proposal returned, or an admission confirmed during closure review) | `… · Processing` / `Responders are working on your report.` and, on a new line, the staff's message to the resident if the update has one | same |
| `command.closure_review` (on) | Closure proposed for independent review | `… · Under Verification` / `The response is finished and is being verified before your report is closed.` (proposed straight from Submitted, for a report reviewed as not actionable or a duplicate: `Staff reviewed your report and are closing it without sending a response team.`, E2E 10 Dec 2026) and, on a new line, the staff's message to the resident if the proposal has one (11 Dec 2026) | same |
| `command.closed` (on) | Independent reviewer approves closure | `… · Completed` / `Your report is closed. Thank you for reporting.` (after a not-actionable or duplicate review, the wording above, 11 Dec 2026) | same |
| `command.review_outcome` (on) | A review finds the report not actionable or a duplicate (it stays Submitted; event `command.review_recorded`, sent instead of a phase notice and only when the finding is new; E2E 10 Dec 2026, under the owner ruling of 18 Nov 2026, ruling `command_review_outcome_notice`) | `… · Under Review` / `Staff reviewed your report and found nothing a response team can act on, so no team will be sent.` or `Staff reviewed your report and found it is about an incident already reported. It is followed up with that report.` | same |
| `command.responders_arrived` (on) | Staff record that responders arrived, once per dispatch (event `command.responders_arrived`, in place of the Processing notice when it is the first response; 11 Dec 2026, ruling `command_arrival_notice`) | `… · Processing` / `Responders have arrived at the reported location.` and, on a new line, the staff's message to the resident if the update has one | same |
| `command.update_posted` (on) | Staff write a message for the resident without changing the status, or (25 Dec 2026) a check newly finds that the report needs more details, once per check | `… · <the report's status>` / `Staff posted an update on your report.` and the message on a new line, or `Staff need more details about your report. Open the report and tell them in the chat.` (a validated report put back for this has that line under the Submitted notice instead) | same |
| `relief.approve` (on) | Manual relief decision: approve | `Relief request, <program>: accepted` / `Staff accepted your relief request. Open it to see the item and quantity.` | `milagros://relief/<intake id>` → relief tracking (ConnectedReliefTrackingScreen) |
| `relief.decline` (on) | Manual relief decision: decline | `…: not accepted` / `Your relief request was not accepted. Open it to see why, if staff gave a reason.` | same |
| `relief.reserve` (on) | Stock held for the request | `…: supplies held for you` / `Supplies are being held for your request. Open it to follow it; this is not yet the handover.` | same |
| `relief.cancel` (on) | Allocation cancelled before release | `…: supplies no longer held` / `The supplies held for your request are no longer held for it. Open it to see the latest.` | same |
| `relief.expire` (on) | Stock hold expired (the approval stays) | `…: hold on supplies ran out` / `The hold on supplies for your request ran out; your request is still accepted. Open it to see the latest.` | same |
| `relief.release` (on) | Goods released | `…: pack being handed out` / `Staff are handing out your pack. It is not yet recorded as collected. Open your request to see the quantity.` | same |
| `relief.deliver` (on) | Delivery recorded | `…: delivery recorded` / `A delivery for your request was recorded. Open it to check what was delivered.` | same |
| `relief.receive` (on) | Receipt recorded | `…: receipt recorded` / `Staff recorded that your family received the supplies. Open it to check the quantity.` | same |
| `relief.resolve_variance` (on) | Receipt variance follow-up resolved | `…: follow-up finished` / `The follow-up on damaged or missing supplies is finished. Open your request to read the result.` | same |
| `evacuation.registry` / `arrive` | Family registered; members checked in | Family evacuation update / `Your family’s evacuation record was updated. Open it to see the latest.` | `milagros://family-evacuation` → My family evacuation |
| `evacuation.transfer_reserve` / `transfer_cancel` / `transfer_depart` / `transfer_receive` | Transfer steps | same | same |
| `evacuation.checkout` | Members checked out | same | same |
| `request.fee_assessed` (on) | An office sets or corrects the assessed fee on a Dokyu request or Tulong application | `Fee to pay · <reference>` / `<service>: the fee is ₱<amount>. Open the request to see how to pay.` (a Tulong application: `Open the application …`) (on a correction: `Fee changed · <reference>` / `the fee is now ₱<amount>`) | `milagros://requests/<request id>` → the request (RequestDetailScreen) |

Not yet covered: the relief intake moving from Requested to Under review (`relief-intake/service.ts`
`start_assessment`). That emit belongs to the relief-intake owner. The key would be `relief.start_assessment`, and it
would need a registry entry.
