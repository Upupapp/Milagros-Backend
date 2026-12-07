import { C } from '../data/collections.ts';
import type { Clock } from '../ports/clock.ts';
import type { DataStore } from '../ports/repository.ts';
import { roleByKey } from '../modules/access/portal/roles.ts';
import { appendIncidentMessage } from '../modules/request-chat/incident.ts';
import { appendMessage } from '../modules/request-chat/service.ts';
import { displayName } from '../lib/format-name.ts';
import { reserveReference } from '../modules/reference/sequences.ts';

/**
 * BE-10 demo seed: a short sample conversation on two of the resident's seeded requests (seed/demo-requests.ts), so the
 * app's chat list and the portal's inbox are not empty. Staff speak under a role title from the vendored role list,
 * never a name. Synthetic wording. Same gates as the demo requests (SEED_DEMO_ON_BOOT + SEED_DEMO_REQUESTS); skipped
 * for a request that already has a chat. No inbox notice is written for the sample messages (the BE-09 notices stay as
 * they are); the chat list shows the unread count.
 */
interface Line {
  from: 'resident' | 'staff';
  hoursAgo: number;
  body: string;
}
const DEMO_CHATS: Array<{ reference: string; staffRole: string; lines: Line[]; staffRead: boolean; residentRead: boolean }> = [
  {
    reference: 'TUL-2026-0004',
    staffRole: 'mswdo-staff',
    staffRead: true,
    residentRead: true,
    lines: [
      {
        from: 'resident',
        hoursAgo: 90,
        body: 'Good morning po. I uploaded the hospital bill. Do I still need to bring the original to the office?',
      },
      {
        from: 'staff',
        hoursAgo: 88,
        body: 'Good morning. Yes, please bring the original hospital bill when you claim the assistance. We are still verifying your application.',
      },
      { from: 'resident', hoursAgo: 87, body: 'Noted po, salamat!' },
    ],
  },
  {
    // BE-12 (owner, 17 Nov 2026): MSWDO staff process the live-birth copy; the chat stays the Civil Registrar's (office label).
    reference: 'DOK-2026-0014',
    staffRole: 'mswdo-staff',
    staffRead: true,
    residentRead: false,
    lines: [
      { from: 'resident', hoursAgo: 30, body: 'Hello po, when can I pick up my birth certificate?' },
      {
        from: 'staff',
        hoursAgo: 20,
        body: 'Your Certificate of Live Birth (Certified Copy) request is approved. We will send you a notice when the copy is ready for pickup at the municipal office.',
      },
    ],
  },
];

export async function seedDemoChats(store: DataStore, clock: Clock): Promise<number> {
  const now = clock.now().getTime();
  let n = 0;
  for (const d of DEMO_CHATS) {
    const r = await store.repo(C.requests).findOne({ reference_no: d.reference });
    if (!r || (await store.repo(C.requestChats).findOne({ request_id: r.id }))) continue;
    const label = roleByKey(d.staffRole)?.title ?? 'LGU staff';
    await store.run(async (tx) => {
      for (const line of d.lines) {
        const at = new Date(now - line.hoursAgo * 3600_000).toISOString();
        await appendMessage(
          tx,
          null,
          r,
          {
            from: line.from,
            label: line.from === 'resident' ? r.applicant_name : label,
            userId: line.from === 'resident' ? r.applicant_user_id : null,
            body: line.body,
            photoFileId: null,
            clientUuid: null,
            at,
          },
          { actor_user_id: null },
        );
      }
      // Each side has read up to its own last message; `staffRead` / `residentRead` also mark the other side's replies read.
      const chat = await tx.repo(C.requestChats).require(r.id);
      const last = chat.last_message!.message_id;
      await tx.repo(C.requestChats).update(chat.id, {
        ...(d.staffRead ? { staff_read_up_to: last, staff_unread: 0 } : {}),
        ...(d.residentRead ? { resident_read_up_to: last, resident_unread: 0 } : {}),
      });
    });
    n++;
  }
  return n;
}

/**
 * Owner, 23 Nov 2026 (incident report chat): one sample Sakuna incident report filed by the demo resident (Perlita, her
 * barangay, the MDRRMO office the app files under) with a short sample conversation, so the app's chat list and the
 * portal's Command & response have an incident chat to show. Synthetic wording, marked sample; the staff reply is under
 * the MDRRMO staff role title. Same gates as the request chats; skipped once the reference exists. No inbox notice.
 */
export const DEMO_INCIDENT_REF = 'IR-2026-0001';
/** Its number before standards batch 4 (owner, 6 Dec 2026): a store seeded earlier is renumbered on the next boot. */
const LEGACY_INCIDENT_REF = 'SAMPLE-IR-0001';
const DEMO_INCIDENT_UUID = 'demo-incident-chat-0001';

/**
 * Standards batch 4: the sample report seeded as SAMPLE-IR-0001 takes IR-2026-0001 (its incident row and its command
 * case; the command history keeps the snapshot it recorded then). Skipped when the new number is already taken. Either
 * way the IR counter of 2026 moves past the sample's number, so a report filed later never takes it.
 */
async function renumberDemoIncident(store: DataStore): Promise<void> {
  await store.run(async (tx) => {
    const old = await tx.repo(C.incidents).findOne({ ref: LEGACY_INCIDENT_REF });
    if (old && old.client_uuid === DEMO_INCIDENT_UUID && !(await tx.repo(C.incidents).findOne({ ref: DEMO_INCIDENT_REF }))) {
      await tx.repo(C.incidents).update(old.id, { ref: DEMO_INCIDENT_REF });
      const c = await tx.repo(C.commandCases).findOne({ incident_id: old.id });
      if (c?.ref === LEGACY_INCIDENT_REF) await tx.repo(C.commandCases).update(c.id, { ref: DEMO_INCIDENT_REF });
    }
    if (await tx.repo(C.incidents).findOne({ ref: DEMO_INCIDENT_REF })) await reserveReference(tx, 'IR', DEMO_INCIDENT_REF);
  });
}
const DEMO_INCIDENT_OWNER = 'perlita.quiambao@example.com';
const DEMO_INCIDENT_LINES: Line[] = [
  {
    from: 'resident',
    hoursAgo: 6,
    body: 'Good morning po. The road near our purok is still flooded this morning (sample report). Is a team coming to check?',
  },
  {
    from: 'staff',
    hoursAgo: 5,
    body: 'Good morning. We received your report and a team will check the area today. If anyone is in danger, call 911.',
  },
];

export async function seedDemoIncidentChat(store: DataStore, clock: Clock): Promise<boolean> {
  await renumberDemoIncident(store);
  if (await store.repo(C.incidents).findOne({ ref: DEMO_INCIDENT_REF })) return false;
  if (await store.repo(C.incidents).findOne({ ref: LEGACY_INCIDENT_REF })) return false;
  const user = await store.repo(C.users).findOne({ email: DEMO_INCIDENT_OWNER });
  const account = user ? await store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
  const office = await store.repo(C.offices).findOne({ key: 'mdrrmo' });
  const barangay = account?.barangay_id ? await store.repo(C.barangays).get(account.barangay_id) : null;
  if (!user || !account || !office || !barangay) return false;
  const now = clock.now().getTime();
  const filed = new Date(now - 7 * 3600_000).toISOString();
  const reporter = displayName(account);
  const data = {
    type: 'flood' as const,
    title: 'Flooded road (sample report)',
    reported_urgency: 'moderate' as const,
    description: 'Sample report for the demo: knee-deep water on the barangay road after overnight rain. No real incident.',
    people: null,
    households: null,
    location: {
      mode: 'manual' as const,
      description: 'Sample location: barangay road near the purok',
      lat: null,
      lng: null,
      accuracy_m: null,
      observed_at: null,
    },
    relation: { kind: 'none' as const, reported_id: '', source: '' },
    evidence_ids: [],
  };
  const label = roleByKey('mdrrmo-staff')?.title ?? 'LGU staff';
  await store.run(async (tx) => {
    const incident = await tx.repo(C.incidents).insert({
      ref: DEMO_INCIDENT_REF,
      client_uuid: DEMO_INCIDENT_UUID,
      user_id: user.id,
      account_id: account.id,
      reporter_name: reporter,
      reporter_mobile: null,
      type_key: data.type,
      type: data.type,
      title: data.title,
      severity: 'medium',
      barangay: barangay.name,
      sitio: data.location.description,
      description: data.description,
      lat: null,
      lng: null,
      photo_file_id: null,
      status: 'New',
      source: 'Mobile App',
      command_managed: true,
      history: [{ status: 'New', by: 'Reporter', at: filed, remarks: null }],
    });
    const c = await tx.repo(C.commandCases).insert({
      id: incident.id,
      incident_id: incident.id,
      ref: DEMO_INCIDENT_REF,
      owner_user_id: user.id,
      office_id: office.id,
      barangay_id: barangay.id,
      barangay: barangay.name,
      event_id: null,
      intake: data,
      assessment: data,
      reporter,
      intake_source: 'citizen',
      phase: 'received',
      legacy_origin: null,
      content_revision: 1,
      verified_revision: null,
      triage: null,
      response_revision: 0,
      evacuees_transported: false,
      response_evidence_ids: [],
      last_response: null,
      active_assignment_id: null,
      current_handoff_id: null,
      receiving_status: 'not_requested',
      closure: null,
      retained_evidence_ids: [],
      public_updates: [
        { phase: 'received', message: 'Report received by the server; staff review pending', occurred_at: filed, recorded_at: filed },
      ],
    });
    await tx.repo(C.commandHistory).insert({
      event_snapshot: null,
      incident_id: c.id,
      action: 'create',
      source: 'Demo seed (sample report)',
      actor_user_id: user.id,
      acting_person_id: user.id,
      occurred_at: filed,
      recorded_at: filed,
      snapshot: c,
    });
    for (const line of DEMO_INCIDENT_LINES) {
      await appendIncidentMessage(
        tx,
        null,
        c,
        {
          from: line.from,
          label: line.from === 'resident' ? reporter : label,
          userId: line.from === 'resident' ? user.id : null,
          body: line.body,
          photoFileId: null,
          clientUuid: null,
          at: new Date(now - line.hoursAgo * 3600_000).toISOString(),
        },
        { actor_user_id: null },
      );
    }
    // The office has read the resident's message (it replied); the resident has not read the reply yet.
    await reserveReference(tx, 'IR', DEMO_INCIDENT_REF);
  });
  return true;
}
