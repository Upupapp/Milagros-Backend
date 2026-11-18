# Resident case-update notices (P1-PRE-04)

**Status: the command (incident report) notices are ON by owner ruling of 18 Nov 2026. Relief, family evacuation and
Tulong fee notices are OFF (not decided, Q-06) and their wording is a draft.**

Trace: Roadmap P1-PRE-04, P1-MDR-01, P1-MSW-03 · Gap IG-39 · Reqs MDR-05, MSW-18, PLT-05, PLT-06 · Open Q-06 (which events,
channel, wording), Q-05 (status labels).

## How it works
1. A service emits a domain event in the same unit of work as the change. The event carries the resident's `user_id`:
   - `command.phase_changed`: `command/cases.ts` `mutate` and `command/admission.ts` admission confirm, which moves
     closure_review back to responding. Both emit only when the phase really changes on a resident-owned report.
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

## Q-06 ruling for advisories (owner, 12 Nov 2026)

The advisory part of Q-06 is decided (BE-04): an S04 advisory's resident notice carries the advisory's own title and
body, and danger-level advisories push too, as Emergency, whenever the `advisory_push` switch is on. See
`src/modules/alerts/push.ts`.

## Q-06 ruling for incident reports (owner, 18 Nov 2026)

"Yes, residents should get a notification when their incident report changes status." Every `command.*` notice is on
(ruling `command_phase_notices`). One notice per phase change, in the Requests channel of the resident's inbox, pushed
where the resident's preferences allow. The body is the reference, the app's status label for the new phase and the
plain line the app shows under that label (mobile `commandPhaseStatus` and `commandPhaseStep`).

Also decided that day: closure review shows **Under Verification**, not Under Review, so the resident does not see
Under Review twice (after validation and during the head's closure review). The app, this mirror and the notice use the
same label.

The relief, family evacuation and Tulong fee notices below are a separate part of Q-06 and stay open (off).

## The list
Status words come only from `app_status.dart` labels (Q-05). Command phases use the mobile `commandPhaseStatus`
mapping and `commandPhaseStep` line. Relief and evacuation stages have no label, so their notices carry no status word.
On: every `command.*` key (owner, 18 Nov 2026). Off: everything else (Q-06 open).

| Key | When | Draft title / body | Opens |
|---|---|---|---|
| `command.received` (on) | Report goes back to Submitted (edited, returned or reopened) | Incident report update / `<ref>: your report is now Submitted. Report received. Staff have not checked it yet.` | `milagros://command-reports/<case id>` → the report (RemoteIncidentReportsScreen) |
| `command.validated` (on) | Staff validate (or cancel a dispatch) | … `is now Under Review. Staff checked the report.` | same |
| `command.dispatched` (on) | Staff dispatch resources | … `is now Assigned. Responders have been assigned.` | same |
| `command.responding` (on) | First response update (or a closure proposal returned, or an admission confirmed during closure review) | … `is now Processing. Responders are working on it.` | same |
| `command.closure_review` (on) | Closure proposed for independent review | … `is now Under Verification. The response is being verified before the report is closed.` | same |
| `command.closed` (on) | Independent reviewer approves closure | … `is now Completed. The response is closed.` | same |
| `relief.approve` / `relief.decline` | Manual relief decision | Relief request update / `Your relief request was updated. Open it to see the latest.` | `milagros://relief/<intake id>` → relief tracking |
| `relief.reserve` / `cancel` / `expire` / `release` / `deliver` / `receive` / `resolve_variance` | Each physical relief step | same | same |
| `evacuation.registry` / `arrive` | Family registered; members checked in | Family evacuation update / `Your family’s evacuation record was updated. Open it to see the latest.` | `milagros://family-evacuation` → My family evacuation |
| `evacuation.transfer_reserve` / `transfer_cancel` / `transfer_depart` / `transfer_receive` | Transfer steps | same | same |
| `evacuation.checkout` | Members checked out | same | same |
| `request.fee_assessed` | An office sets or corrects the assessed fee on a request | Request update / `<service> · <reference>: a fee was added. Open the request to see the amount and pay.` (on a correction: `the fee was changed`) | `milagros://requests/<request id>` |

Not yet covered: the relief intake moving from Requested to Under review (`relief-intake/service.ts`
`start_assessment`). That emit belongs to the relief-intake owner. The key would be `relief.start_assessment`, and it
would need a registry entry.
