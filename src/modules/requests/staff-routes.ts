import { RELEASE_ID_TYPE_KEYS } from './id-check.ts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { requireStaff } from '../access/service.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { fileMyAppeal, pickupList, reissueClaimCode } from './appeals.ts';
import { HistoryKind, MobileServiceRequest } from './routes.ts';
import { OrNumber } from '../payments/routes.ts';
import { replaceFlagged, resubmitMine } from './service.ts';
import { linkResidentByStaff } from '../imports/link.ts';
import {
  assessFee,
  claimRequest,
  fileWalkIn,
  recordPayment,
  staffQueue,
  staffRequestDetail,
  tickRequirement,
  transitionRequest,
} from './staff.ts';

const bearer = [{ bearerAuth: [] }];
const IdParams = z.object({ id: z.string().min(1).meta({ description: 'Request id or reference number' }) });

/** Historical imports: an imported past record's file details. */
const ImportedInfo = z
  .object({
    import_id: z.string(),
    import_ref: z.string(),
    filename: z.string(),
    file_row: z.number().int(),
    name_in_file: z.string(),
    birthdate: z.string().nullable(),
    barangay: z.string(),
    reference: z.string().nullable().meta({ description: 'The reference number in the file (voucher or control number)' }),
    remarks: z.string().nullable(),
    amount_centavos: z.number().int().nullable(),
    linked: z.boolean().meta({ description: 'A resident account is linked (applicant_account_id)' }),
  })
  .meta({ id: 'ImportedRecordInfo' });

const StaffQueueRow = z
  .object({
    id: z.string(),
    reference_no: z.string(),
    kind: z.enum(['dokyu', 'tulong']),
    service_key: z.string(),
    item: z.string(),
    type_name: z.string(),
    applicant_name: z.string(),
    applicant_account_id: z.string().nullable().meta({ description: 'Null for an imported past record no resident is linked to yet' }),
    barangay: z.string(),
    barangay_id: z.string(),
    status: z.string(),
    stage: z.number().int().meta({ description: 'Timeline position (portal stageOf): 0 Submitted … 4 Released, -1 off the timeline' }),
    submitted_at: z.string(),
    source: z.enum(['Mobile App', 'Barangay Encoder', 'Imported']),
    handled_by: z.enum(['barangay', 'lgu']),
    claimed_by_user_id: z.string().nullable(),
    claimed_by_name: z.string().nullable(),
    open_flags: z.number().int(),
    requires_payment: z.boolean(),
    paid: z.boolean(),
    appeal_state: z.enum(['open', 'granted', 'denied']).nullable(),
    can_work: z.boolean().meta({
      description:
        'True when this person can claim and work the request: they hold Process on its service, and it is not a municipal (lgu) service seen by barangay staff, who can follow it but not work it',
    }),
    imported: ImportedInfo.nullable().meta({
      description: 'Historical imports: what the file said, for a past record staff imported (source Imported); null otherwise',
    }),
    service_switched_off: z.boolean().meta({
      description:
        'DOKYU-TWO-SERVICES.md: the Dokyu service was taken out of the app (Archived) after this request was filed. The request is still worked as usual; no new ones can be filed',
    }),
    version: z.number().int(),
  })
  .meta({ id: 'StaffRequestRow' });

const Step = z
  .object({ label: z.string(), action: z.string(), to: z.string(), danger: z.boolean(), allowed: z.boolean(), blocked: z.string() })
  .meta({ id: 'WorkflowStep' });

const StaffRequestDetail = StaffQueueRow.extend({
  request: MobileServiceRequest,
  contact: z
    .object({
      name: z.string().nullable(),
      barangay: z.string().nullable(),
      purok: z.string().nullable(),
      mobile: z.string().nullable(),
      email: z.string().nullable(),
    })
    .nullable()
    .meta({ description: 'The contact details the resident confirmed on the form; null when the app sent none (and for a walk-in)' }),
  answers: z.array(z.object({ step: z.string(), key: z.string(), label: z.string(), value: z.unknown() })),
  requirements: z.array(
    z.object({
      label: z.string(),
      mandatory: z.boolean(),
      answer: z.enum(['file', 'text', 'office']).meta({
        description:
          'text: met by what the resident typed in Purpose, not by a file; office: a step the office does itself (an interview, a case study), which cannot be flagged (400 OFFICE_REQUIREMENT)',
      }),
      received: z.boolean(),
      flag: z.object({ id: z.string(), reason: z.string(), flagged_at: z.string() }).nullable(),
      file_ids: z.array(z.string()),
    }),
  ),
  payment: z.object({
    required: z.boolean(),
    fee: z.string(),
    needs_fee: z.boolean(),
    paid: z.boolean(),
    method: z.string().nullable(),
    reference: z.string().nullable(),
    or_number: z.string().nullable().meta({ description: 'The paper Official Receipt number, when the cashier recorded one' }),
    refund_due: z.boolean().meta({
      description:
        'BE-11: a payment was made and the request then closed undelivered (Cancelled or Rejected): refund it (POST /staff/payments/{id}/refund). False once refunded in full',
    }),
    refund_payment_ids: z.array(z.string()).meta({ description: 'BE-11: the payments to refund (empty unless `refund_due`)' }),
  }),
  history: z.array(
    z.object({
      status: z.string(),
      at: z.string(),
      remarks: z.string().nullable(),
      actor: z.string(),
      by_user_id: z.string().nullable(),
      kind: HistoryKind,
    }),
  ),
  steps: z
    .array(Step)
    .meta({ description: 'What can happen next (portal nextSteps), with whether this person may take it and why not yet' }),
  missing_actions: z.array(z.string()),
  wrong_level: z.boolean(),
  appeal: z
    .object({
      grounds: z.string(),
      filed_at: z.string(),
      state: z.enum(['open', 'granted', 'denied']),
      decision: z.string().nullable(),
      decided_at: z.string().nullable(),
      decided_by: z.string().nullable(),
      filed_by: z.string(),
      rejected_by: z.string(),
      rejected_by_user_id: z.string().nullable(),
    })
    .nullable(),
  release: z
    .object({
      expires_at: z.string().nullable(),
      marked_at: z.string(),
      released_at: z.string().nullable(),
      released_by: z.string().nullable(),
      released_to: z.string().nullable(),
      pickup: z.string(),
      method: z.enum(['claim_code', 'id_checked']).nullable(),
      id_check: z.object({ id_type: z.string(), last4: z.string(), label: z.string() }).nullable().optional().meta({
        description: 'v1.1.3: the ID checked at release (type and last 4 digits only); null for a claim code or a legacy free-text check',
      }),
    })
    .nullable()
    .meta({ description: 'The claim code is not shown to staff: the resident presents it at pickup' }),
  rejection: z.object({ reason: z.string().nullable(), guidance: z.string().nullable(), rejected_at: z.string().nullable() }).nullable(),
}).meta({ id: 'StaffRequestDetail' });

export const staffRequestRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store;
  const staffOnly = async (req: Parameters<typeof requireStaff>[0]) => {
    await requireStaff(req);
  };

  app.get(
    '/staff/requests',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'listStaffRequests',
        summary: 'Request queue (Dokyu) or Applications (Tulong), oldest first',
        description:
          'Needs the "Request queue" (dokyu) or "Applications" (tulong) sub. Scoped to your barangays and to items you can View. `status`: open (default), all, or one status. `mine`: requests you claimed.',
        security: bearer,
        querystring: z.object({
          kind: z.enum(['dokyu', 'tulong']),
          status: z.string().optional(),
          barangay: z.string().optional(),
          barangay_id: z.uuid().optional(),
          item: z.string().optional(),
          source: z.enum(['Mobile App', 'Barangay Encoder', 'Imported']).optional(),
          mine: z.stringbool().optional(),
          appeal: z.enum(['open', 'decided', 'any', 'none']).optional().meta({
            description:
              'v1.1.2: `open` (an appeal waiting for a decision), `decided` (granted or denied), `any` (ever appealed), `none` (never appealed). Without `status`, all statuses are searched',
          }),
          q: z.string().trim().max(100).optional(),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({ items: z.array(StaffQueueRow), total: z.number().int(), next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const { barangay, barangay_id, ...q } = req.query;
      const brgy = await barangayFilter(store, { barangay, barangay_id });
      return staffQueue(req, q, brgy);
    },
  );

  app.get(
    '/staff/requests/:id',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'getStaffRequest',
        summary: 'One request: answers, requirements, payment, history and the next steps',
        security: bearer,
        params: IdParams,
        response: { 200: StaffRequestDetail, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffRequestDetail(req, req.params.id),
  );

  app.post(
    '/staff/requests/:id/link-resident',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'linkImportedRequestResident',
        summary: 'Link an imported past Tulong record to a resident (historical imports)',
        description:
          'For a record imported from a file (source Imported) that no resident was linked to, or the wrong one. Needs Import past records on its program. ' +
          'The same resident again changes nothing. 409 NOT_IMPORTED for any other request; 409 VERSION_CONFLICT on a stale `expected_version`. Audited (request.link_resident).',
        security: bearer,
        params: IdParams,
        body: z.object({ expected_version: z.number().int().min(1), account_id: z.string().min(1).max(64) }).strict(),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => linkResidentByStaff(req, req.params.id, req.body),
  );

  app.post(
    '/staff/requests/:id/transition',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'transitionRequest',
        summary: 'Move a request to its next status',
        description: [
          'Follows the portal workflow (nextSteps): Submitted/Pending Review/Resubmitted → Under Verification (Process); Under Verification → Approved (Approve) or Under Review (Process, flag a requirement);',
          'Under Review → Resubmitted (Process) or Under Review (flag another); Approved → Mark to Release (Process); Mark to Release → Released (Release); any of these → Rejected (Approve).',
          '409 ILLEGAL_TRANSITION for any other move; 403 MISSING_ACTION "Needs the X action on <item>"; 403 WRONG_LEVEL for barangay staff on a municipal service;',
          '409 STEP_BLOCKED when the portal would block it (every requirement received before Approved; paid before Mark to Release). Rejected needs `reason` (≥10 chars) and takes `guidance`; Under Review needs `requirement` and `reason` (≥5).',
          'Mark to Release issues the claim code (sent to the resident, never shown to staff). Released needs `released_to` and pickup verification: the `claim_code` (422 CLAIM_CODE_MISMATCH / CLAIM_CODE_EXPIRED), or an ID check with `id_type` and `last4` (v1.1.3; exactly the last 4 digits). A full ID number anywhere (last4, remarks, released_to) is 400 FULL_ID_NOT_ALLOWED. Deprecated: `id_checked: true` with remarks (≥10 chars, no ID number) is still accepted until v1.2.0, which removes it.',
          'Appeals: a rejection within 30 days can be recorded (to Under Review, `grounds`); an open appeal is granted (to Under Verification) or denied (to Rejected, final) with `reason`, by someone other than the person who rejected it, or by a Super Admin.',
        ].join(' '),
        security: bearer,
        params: IdParams,
        body: z.object({
          to: z.string().min(1),
          remarks: z.string().max(1000).optional(),
          reason: z.string().max(1000).optional(),
          guidance: z.string().max(1000).optional(),
          requirement: z.string().optional(),
          released_to: z.string().max(200).optional(),
          claim_code: z.string().max(40).optional(),
          id_checked: z.boolean().optional().meta({
            deprecated: true,
            description:
              'Deprecated since v1.1.3; will be removed in v1.2.0. Send `id_type` + `last4` instead (a full ID number is 400 FULL_ID_NOT_ALLOWED).',
          }),
          id_type: z.enum(RELEASE_ID_TYPE_KEYS).optional().meta({ description: 'v1.1.3: the ID the claimant showed (no claim code)' }),
          last4: z
            .string()
            .max(40)
            .optional()
            .meta({ description: 'v1.1.3: the last 4 digits of that ID only; a full number is 400 FULL_ID_NOT_ALLOWED' }),
          grounds: z.string().max(2000).optional(),
          payout: z
            .object({
              form: z.enum(['Cash', 'Goods', 'Service']).optional(),
              amount_centavos: z.number().int().positive().max(100_000_000).nullable().optional(),
              description: z.string().trim().max(500).optional(),
            })
            .optional()
            .meta({
              description:
                'Tulong only, on the move to Released (QA, 1 Dec 2026): the payout form (the program form when left out) and the amount released in centavos. Ignored for Dokyu.',
            }),
          amount_approved_centavos: z.number().int().positive().max(100_000_000).optional().meta({
            description:
              'Tulong only, on the move to Approved (25 Dec 2026): the amount approved, in centavos; the resident sees it. What was actually given is the payout, on the release. 400 AMOUNT_NOT_ALLOWED on any other move or for Dokyu.',
          }),
          version: z.number().int().optional().meta({
            description:
              'The request `version` you last read. Mismatch: 409 VERSION_CONFLICT (v1.1.5; was STALE) with `details {expected, actual}`; `details.legacy_code: "STALE"` and `details.version` remain until v1.2.0.',
          }),
        }),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409, 422) },
      },
    },
    async (req) => transitionRequest(req, req.params.id, req.body),
  );

  app.post(
    '/staff/requests/:id/requirements',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'tickRequirement',
        summary: 'Tick a requirement as received (or untick it)',
        description:
          'Process on the item; only while the request is being checked (Submitted … Under Review). A flagged requirement waits for the resident.',
        security: bearer,
        params: IdParams,
        body: z.object({ requirement: z.string().min(1), received: z.boolean() }),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => tickRequirement(req, req.params.id, req.body),
  );

  app.post(
    '/staff/requests/:id/fee',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'assessRequestFee',
        summary: 'Set the fee the office assesses for this request',
        security: bearer,
        params: IdParams,
        body: z.object({
          amount: z
            .number()
            .min(1)
            .max(1_000_000)
            .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use at most two decimals, such as 120.50')
            .meta({ description: 'Pesos, with centavos when needed (120.5 is ₱120.50). Can be corrected until the fee is paid' }),
        }),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => assessFee(req, req.params.id, req.body.amount),
  );

  app.post(
    '/staff/requests/:id/payment',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'recordRequestPayment',
        summary: 'Record a payment taken at the counter (mock; issues the receipt)',
        description:
          'v1.1.6: cashier only: the Treasurer roles (`treasurer`, `treasurer-staff`; `barangay-treasurer` for barangay-handled fees in their barangays) and the Super Admin, for any fee-bearing request in their scope. Anyone else: 403 `CASHIER_ROLE_REQUIRED`; a Barangay Treasurer on a municipal fee: 403 `WRONG_LEVEL`.',
        security: bearer,
        params: IdParams,
        body: z.object({ method: z.enum(['Onsite', 'GCash', 'Maya']), or_number: OrNumber.optional() }),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => recordPayment(req, req.params.id, req.body.method, req.body.or_number ?? null),
  );

  app.post(
    '/staff/requests/:id/claim',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'claimRequest',
        summary: 'Take a request into my work queue',
        description: 'Process on the item. 409 ALREADY_CLAIMED when someone else has it, unless the Super Admin passes `force`.',
        security: bearer,
        params: IdParams,
        body: z.object({ force: z.boolean().optional() }).optional(),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => claimRequest(req, req.params.id, true, req.body?.force ?? false),
  );

  app.post(
    '/staff/requests/:id/unclaim',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'unclaimRequest',
        summary: 'Put a request back in the shared queue',
        security: bearer,
        params: IdParams,
        body: z.object({ force: z.boolean().optional() }).optional(),
        response: { 200: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => claimRequest(req, req.params.id, false, req.body?.force ?? false),
  );

  app.post(
    '/staff/requests/:id/claim-code',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'reissueClaimCode',
        summary: 'Reissue the claim code (the old one stops working)',
        description:
          'Process on the item; only while Mark to Release. The new code is valid for CLAIM_CODE_DAYS (default 30) and is sent to the resident, never to staff.',
        security: bearer,
        params: IdParams,
        response: { 200: StaffRequestDetail, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => reissueClaimCode(req, req.params.id),
  );

  app.post(
    '/staff/requests/walk-in',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'fileWalkIn',
        summary: 'File a walk-in request at the counter',
        description:
          'For a verified resident in your barangays (by account id or resident number, MM-RES-…); Process on the item. Same form, window and eligibility rules as the app. `received`: requirements handed over at the counter; `purpose` is required (400 RECORD_DETAILS_REQUIRED) for a document that needs the details of the record (birth and death certificates); `pay_now` on a fee that is not set yet is 409 FEE_NOT_SET; `pay_now`: payment taken now (v1.1.6: cashier roles only, else 403 `CASHIER_ROLE_REQUIRED`; file without it and the Treasurer records the payment). Source "Barangay Encoder".',
        security: bearer,
        body: z.object({
          resident_id: z.string().min(1),
          service_key: z.string().min(1),
          purpose: z.string().max(500).optional(),
          form_fields: z.record(z.string(), z.unknown()).optional(),
          attachments: z
            .array(z.object({ requirement: z.string().min(1), file_id: z.uuid() }))
            .max(20)
            .optional(),
          received: z.array(z.string()).max(50).optional(),
          pay_now: z.enum(['GCash', 'Maya', 'Onsite']).optional(),
          or_number: OrNumber.optional().meta({ description: 'With `pay_now`: the paper Official Receipt number' }),
          remarks: z.string().max(500).optional(),
        }),
        response: { 201: StaffRequestDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await fileWalkIn(req, req.body)),
  );

  app.get(
    '/staff/pickup',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['requests'],
        operationId: 'listPickup',
        summary: 'Release & pickup (Dokyu) or Payouts (Tulong)',
        description:
          'Needs the "Release & pickup" sub (dokyu) or "Payouts" (tulong). `status`: waiting (default: Mark to Release; Tulong also Approved), released, all. v1.1.4: `barangay`/`barangay_id` outside your scope → 403 OUT_OF_SCOPE (was an empty list), as on payments and payouts. Release with POST /staff/requests/{id}/transition {to: "Released", released_to, claim_code}.',
        security: bearer,
        querystring: z.object({
          kind: z.enum(['dokyu', 'tulong']),
          status: z.enum(['waiting', 'released', 'all']).optional(),
          barangay: z.string().optional(),
          barangay_id: z.uuid().optional(),
          q: z.string().trim().max(100).optional(),
          cursor: z.string().optional().meta({ description: "v1.1.2: opt-in paging (pass the reply's `next_cursor`)" }),
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(200)
            .optional()
            .meta({ description: 'v1.1.2: opt-in paging; without `limit` or `cursor` the whole list comes back as before' }),
        }),
        response: {
          200: z.object({
            next_cursor: z.string().nullable().meta({ description: 'v1.1.2: null on the last page (always null without paging)' }),
            items: z.array(
              z.object({
                id: z.string(),
                reference_no: z.string(),
                kind: z.enum(['dokyu', 'tulong']),
                item: z.string(),
                type_name: z.string(),
                applicant_name: z.string(),
                barangay: z.string(),
                barangay_id: z.string(),
                status: z.string(),
                pickup: z.string().nullable(),
                since: z.string(),
                released_to: z.string().nullable(),
                released_by: z.string().nullable(),
                can_release: z.boolean(),
              }),
            ),
            total: z.number().int(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const { barangay, barangay_id, ...q } = req.query;
      return pickupList(req, q, await barangayFilter(store, { barangay, barangay_id }));
    },
  );

  app.post(
    '/citizen/requests/:id/appeal',
    {
      schema: {
        tags: ['requests'],
        operationId: 'appealMyRequest',
        summary: 'Appeal a rejection (once, within 30 days)',
        description:
          'The request reads Under Review while the appeal is open; an officer other than the one who rejected it, or a Super Admin, decides. 409 NOT_REJECTED / APPEAL_USED / APPEAL_CLOSED (after `appeal_until`); 400 GROUNDS_REQUIRED (under 10 characters).',
        security: bearer,
        params: IdParams,
        body: z.object({ grounds: z.string().max(2000) }),
        response: { 200: MobileServiceRequest, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => fileMyAppeal(req, req.params.id, req.body.grounds),
  );

  app.post(
    '/citizen/requests/:id/requirements/:flagId/replace',
    {
      schema: {
        tags: ['requests'],
        operationId: 'replaceFlaggedRequirement',
        summary: 'Replace the document for a flagged requirement',
        description:
          'Upload the new file (purpose requirement) first. Resolves that flag; the status stays Under Review until you resubmit.',
        security: bearer,
        params: IdParams.extend({ flagId: z.string().min(1) }),
        body: z.object({ file_id: z.uuid() }),
        response: { 200: MobileServiceRequest, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => replaceFlagged(req, req.params.id, req.params.flagId, req.body.file_id),
  );

  app.post(
    '/citizen/requests/:id/resubmit',
    {
      schema: {
        tags: ['requests'],
        operationId: 'resubmitMyRequest',
        summary: 'Resubmit after replacing every flagged requirement',
        description:
          '409 FLAGS_OPEN while a flagged requirement is not replaced (one whose `answer` is `office` does not count: it is cleared). The request becomes Resubmitted and goes back to the queue.',
        security: bearer,
        params: IdParams,
        response: { 200: MobileServiceRequest, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => resubmitMine(req, req.params.id),
  );
};
