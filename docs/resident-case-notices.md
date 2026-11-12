# Resident case-update notices (P1-PRE-04)

**Status: mechanism only. Every notice is OFF by default. All wording is a DRAFT pending Q-06.**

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

Enable a notice only after the owner approves it (Q-06), or in a throwaway test backend.

## Inbox row
- `category` is `requests` (draft channel, Q-06). `level` is `info`.
- `kind` is `case.<key>`, for example `case.command.validated`.
- `data.notice` is `<key>`.
- The mobile app routes on `deep_link`, then falls back to the `case.<area>.` kind.

## Q-06 ruling for advisories (owner, 12 Nov 2026)

The advisory part of Q-06 is decided (BE-04): an S04 advisory's resident notice carries the advisory's own title and
body, and danger-level advisories push too, as Emergency, whenever the `advisory_push` switch is on. See
`src/modules/alerts/push.ts`. The case notices below are a separate part of Q-06 and stay open.

## The list for the owner (Q-06)
Status words come only from `app_status.dart` labels (Q-05). Command phases use the mobile `commandPhaseStatus`
mapping. Relief and evacuation stages have no label, so their notices carry no status word.

| Key | When | Draft title / body | Opens |
|---|---|---|---|
| `command.received` | Report goes back to Submitted (edited, returned or reopened) | Incident report update / `<ref>: your report is now Submitted.` | `milagros://command-reports/<case id>` → the report (RemoteIncidentReportsScreen) |
| `command.validated` | Staff validate (or cancel a dispatch) | … `is now Under Review.` | same |
| `command.dispatched` | Staff dispatch resources | … `is now Assigned.` | same |
| `command.responding` | First response update (or a closure proposal returned, or an admission confirmed during closure review) | … `is now Processing.` | same |
| `command.closure_review` | Closure proposed for independent review | … `is now Under Review.` | same |
| `command.closed` | Independent reviewer approves closure | … `is now Completed.` | same |
| `relief.approve` / `relief.decline` | Manual relief decision | Relief request update / `Your relief request was updated. Open it to see the latest.` | `milagros://relief/<intake id>` → relief tracking |
| `relief.reserve` / `cancel` / `expire` / `release` / `deliver` / `receive` / `resolve_variance` | Each physical relief step | same | same |
| `evacuation.registry` / `arrive` | Family registered; members checked in | Family evacuation update / `Your family’s evacuation record was updated. Open it to see the latest.` | `milagros://family-evacuation` → My family evacuation (behind its adult-PIN boundary) |
| `evacuation.transfer_reserve` / `transfer_cancel` / `transfer_depart` / `transfer_receive` | Transfer steps | same | same |
| `evacuation.checkout` | Members checked out | same | same |
| `request.fee_assessed` | An office sets or corrects the assessed fee on a request | Request update / `<service> · <reference>: a fee was added. Open the request to see the amount and pay.` (on a correction: `the fee was changed`) | `milagros://requests/<request id>` |

Not yet covered: the relief intake moving from Requested to Under review (`relief-intake/service.ts`
`start_assessment`). That emit belongs to the relief-intake owner. The key would be `relief.start_assessment`, and it
would need a registry entry.
