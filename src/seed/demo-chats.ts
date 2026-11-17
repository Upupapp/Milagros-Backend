import { C } from '../data/collections.ts';
import type { Clock } from '../ports/clock.ts';
import type { DataStore } from '../ports/repository.ts';
import { roleByKey } from '../modules/access/portal/roles.ts';
import { appendMessage } from '../modules/request-chat/service.ts';

/**
 * BE-10 demo seed: a short sample conversation on two of the resident's seeded requests (seed/demo-requests.ts), so the
 * app's chat list and the portal's inbox are not empty. Staff speak under a role title from the vendored role list,
 * never a name. Synthetic wording. Same gates as the demo requests (SEED_DEMO_ON_BOOT + SEED_DEMO_REQUESTS); skipped
 * for a request that already has a chat. No inbox notice is written for the sample messages (the BE-09 notices stay as
 * they are); the chat list shows the unread count.
 */
interface Line { from: 'resident' | 'staff'; hoursAgo: number; body: string }
const DEMO_CHATS: Array<{ reference: string; staffRole: string; lines: Line[]; staffRead: boolean; residentRead: boolean }> = [
  {
    reference: 'SAMPLE-TUL-0004', staffRole: 'mswdo-staff', staffRead: true, residentRead: true,
    lines: [
      { from: 'resident', hoursAgo: 90, body: 'Good morning po. I uploaded the hospital bill. Do I still need to bring the original to the office?' },
      { from: 'staff', hoursAgo: 88, body: 'Good morning. Yes, please bring the original hospital bill when you claim the assistance. We are still verifying your application.' },
      { from: 'resident', hoursAgo: 87, body: 'Noted po, salamat!' },
    ],
  },
  {
    // BE-12 (owner, 17 Nov 2026): MSWDO staff process the live-birth copy; the chat stays the Civil Registrar's (office label).
    reference: 'SAMPLE-DOK-0014', staffRole: 'mswdo-staff', staffRead: true, residentRead: false,
    lines: [
      { from: 'resident', hoursAgo: 30, body: 'Hello po, when can I pick up my birth certificate?' },
      { from: 'staff', hoursAgo: 20, body: 'Your Certificate of Live Birth request is approved. We will send you a notice when the copy is ready for release at the municipal office.' },
    ],
  },
];

export async function seedDemoChats(store: DataStore, clock: Clock): Promise<number> {
  const now = clock.now().getTime();
  let n = 0;
  for (const d of DEMO_CHATS) {
    const r = await store.repo(C.requests).findOne({ reference_no: d.reference });
    if (!r || await store.repo(C.requestChats).findOne({ request_id: r.id })) continue;
    const label = roleByKey(d.staffRole)?.title ?? 'LGU staff';
    await store.run(async (tx) => {
      for (const line of d.lines) {
        const at = new Date(now - line.hoursAgo * 3600_000).toISOString();
        await appendMessage(tx, null, r, {
          from: line.from, label: line.from === 'resident' ? r.applicant_name : label, userId: line.from === 'resident' ? r.applicant_user_id : null,
          body: line.body, photoFileId: null, clientUuid: null, at,
        }, { actor_user_id: null });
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
