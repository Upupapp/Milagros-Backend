import { randomUUID } from 'node:crypto';
import { C } from '../../data/collections.ts';
import type { DataStore } from '../../ports/repository.ts';
import type { ContactDataType, ContactState } from './schemas.ts';

/**
 * BE-06 (owner, 12 Nov 2026): the LGU's published hotlines as verified, published public coordination contacts, in this
 * order (the `order` field). Only these six numbers, exactly as the Municipality of Milagros website lists them
 * (milagrosmasbate.gov.ph/company, checked 2 Oct 2026; the same source the mobile app's MockCatalog.emergencyHotlines
 * cites), stored in E.164. Never add a number here without an LGU source. 911 is not here: it stays the protected
 * fallback on the older hotline list (GET /hotlines).
 *
 * Fields the source does not give use the most neutral value the schema allows: office = the LGU office that runs the
 * line when there is one (MDRRMO, Municipal Health Office, Office of the Mayor), else the MDRRMO, which keeps the
 * emergency directory; group = the matching group (MDRRMO, BFP, PNP), else `Agency` (no group fits a health office,
 * the Coast Guard or the mayor's line); no barangay limits (municipal); availability unknown; no website or location.
 * "Verified" here means checked against the LGU's published list on that date, not that anyone dialled the line.
 *
 * Idempotent: a contact whose number is already a managed contact is left alone, so the seed never overwrites what
 * staff changed.
 */
const SOURCE = 'Municipality of Milagros website, milagrosmasbate.gov.ph/company (checked 2 Oct 2026)';
const CHECKED = '2026-10-02T00:00:00+08:00';
/** The source is treated as current for a year from the check; staff re-verify before then. */
const EXPIRES = '2027-10-02T00:00:00+08:00';
export const LGU_HOTLINES: { name: string; organization: string; group: ContactDataType['group']; office: string; phone: string }[] = [
  {
    name: 'MDRRMO Milagros, Masbate',
    organization: 'Municipal Disaster Risk Reduction and Management Office',
    group: 'MDRRMO',
    office: 'mdrrmo',
    phone: '+639632260916',
  },
  { name: 'Municipal Health Office', organization: 'Municipal Health Office', group: 'Agency', office: 'health', phone: '+639319990458' },
  { name: 'Bureau of Fire Protection', organization: 'Bureau of Fire Protection', group: 'BFP', office: 'mdrrmo', phone: '+639213571676' },
  { name: 'PNP Milagros, Masbate', organization: 'Philippine National Police', group: 'PNP', office: 'mdrrmo', phone: '+639985986045' },
  { name: 'Philippine Coast Guard', organization: 'Philippine Coast Guard', group: 'Agency', office: 'mdrrmo', phone: '+639466324458' },
  {
    name: 'LGU main line (Office of the Mayor)',
    organization: 'Office of the Mayor',
    group: 'Agency',
    office: 'mayor',
    phone: '+63565782035',
  },
];

export async function seedLguHotlines(store: DataStore) {
  return store.run(async (tx) => {
    let added = 0;
    for (const [i, h] of LGU_HOTLINES.entries()) {
      if (await tx.repo(C.hotlines).findOne({ managed_directory: true, number: h.phone })) continue;
      const office = await tx.repo(C.offices).findOne({ key: h.office });
      if (!office) continue;
      const data: ContactDataType = {
        name: h.name,
        organization: h.organization,
        group: h.group,
        office_id: office.id,
        barangay_ids: [],
        event_ids: [],
        centre_ids: [],
        phone: h.phone,
        website: null,
        visibility: 'public',
        public_location: null,
        private_location: '',
        public_source_label: SOURCE,
        source_evidence: `${SOURCE}; seeded from the LGU's published list, not dialled`,
        source_checked_at: CHECKED,
        source_expires_at: EXPIRES,
        fallback: 'If this line does not answer, call 911.',
        private_note: '',
      };
      const verification = {
        id: randomUUID(),
        content_revision: 1,
        verified_by: null,
        recorded_at: CHECKED,
        checked_at: CHECKED,
        expires_at: EXPIRES,
        evidence: `Checked against ${SOURCE}`,
      };
      const state: ContactState = {
        data,
        content_revision: 1,
        verification,
        publication: { content_revision: 1, verification_id: verification.id, published_by: null, at: CHECKED },
        revoked_at: null,
        revoked_reason: null,
        availability: { value: 'unknown', source_evidence: '', checked_at: null, expires_at: null },
        order: i + 1,
      };
      await tx.repo(C.hotlines).insert({
        name: h.name,
        office: h.organization,
        number: h.phone,
        kind: 'emergency',
        source: SOURCE,
        shown: false,
        sort: 100,
        managed_directory: true,
        coordination: state,
      });
      added++;
    }
    return { added };
  });
}
