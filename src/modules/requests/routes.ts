import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { exportFileName } from '../../lib/file-names.ts';
import type { RequestRow } from '../../data/collections.ts';
import { cancelMyRequest, correctMyDetails, getMyRequest, listMyRequests, myRequest, submitRequest } from './service.ts';
import { assertOutput } from './output.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { definitionAt } from '../catalog/service.ts';
import { ensureIndividual } from '../residents/profile.ts';

/** The released document's file: "milagros-dok-2026-0014-2026-12-05.pdf", its reference and release day (standards batch 4). */
const outputFileName = (r: RequestRow, now: Date) => exportFileName(r.reference_no, 'pdf', { date: r.release?.released_at ?? now });

const bearer = [{ bearerAuth: [] }];

/** BE-11: a step moves the status (or files the request); a note is written without moving it and keeps the current status. */
export const HistoryKind = z.enum(['step', 'note']).meta({
  description:
    'BE-11: `step` when the status moved (or the request was filed); `note` for an entry written without moving it (payment received, fee assessed or corrected, claim code reissued, refund due, refund, a move between duplicate accounts), whose `status` is just the status it was in. A timeline maps steps to its status entries and shows notes under them. Entries from before BE-11 are defaulted: same status as the entry before → note, else step.',
});

const Refund = z.object({
  state: z.enum(['due', 'partial', 'refunded']),
  amount_centavos: z.number().int(),
  amount: z.string(),
  reference: z.string().meta({ description: 'The payment (PAY-…)' }),
  office: z.string().meta({ description: 'Where the money is given back' }),
  at: z.string().nullable(),
});

export const MobileServiceRequest = z
  .object({
    id: z.string(),
    referenceNumber: z.string(),
    applicantId: z.string(),
    applicantName: z.string(),
    typeName: z.string(),
    category: z.enum(['dokyu', 'tulong']),
    office: z.string(),
    purpose: z.string(),
    cleared_at: z.string().optional().meta({
      description:
        'Assistance that was given, after its retention period (27 Dec 2026): when what the resident wrote and uploaded was deleted. Who got which help and when stays, so it isn’t given twice.',
    }),
    submittedAt: z.string(),
    status: z.string(),
    statusHistory: z.array(
      z.object({
        status: z.string(),
        at: z.string(),
        remarks: z.string().nullable(),
        actor: z.string(),
        kind: HistoryKind,
      }),
    ),
    attachments: z.array(
      z.object({
        id: z.string(),
        fileName: z.string(),
        category: z.enum(['image', 'pdf', 'docx', 'video', 'other']),
        sizeBytes: z.number().int(),
        localPath: z.null(),
        remoteUrl: z.string().nullable(),
        addedAt: z.string(),
        documentTypeLabel: z.string(),
      }),
    ),
    citizenRemarks: z.string().nullable(),
    adminRemarks: z.string().nullable(),
    rejectionGuidance: z.string().nullable(),
    flaggedRequirements: z.array(
      z.object({
        id: z.string(),
        requirementLabel: z.string(),
        answer: z.enum(['file', 'text', 'office']).meta({
          description:
            'file: send a new file (POST …/requirements/{flagId}/replace). text: the resident corrects what they typed in Purpose (PUT /citizen/requests/{id}/details). office: a step the office does itself; it can no longer be flagged',
        }),
        reason: z.string(),
        flaggedAt: z.string(),
        resolvedAt: z.string().nullable(),
        cleared_by: z.enum(['appeal', 'replacement']).nullable().meta({
          description:
            'What cleared the flag: replacement (the resident sent or brought the correction) or appeal (a granted appeal cleared it and nothing was replaced). Null while it is open',
        }),
      }),
    ),
    expectedDays: z.string(),
    formFields: z.record(z.string(), z.unknown()),
    requiresPayment: z.boolean(),
    fee: z.string(),
    paymentMethod: z.string().nullable(),
    receipt: z
      .object({
        type: z.enum(['gcash', 'maya', 'onsite', 'free']),
        amount: z.string(),
        referenceNumber: z.string(),
        dateTime: z.string(),
        residentName: z.string(),
        serviceName: z.string(),
        requestReferenceNumber: z.string(),
        officialReceiptNumber: z
          .string()
          .nullable()
          .meta({ description: 'The paper Official Receipt number, when the cashier recorded one' }),
      })
      .nullable(),
    refund: Refund.nullable().meta({
      description:
        'Money going back to the resident. due: paid, and the request then closed undelivered, or paid for a fee the office has since corrected while the current fee is still unpaid; partial or refunded: what a cashier gave back (the receipt may still be there when it was refunded after release). Null otherwise, and again null once paid anew',
    }),
    other_refund: Refund.nullable().meta({
      description:
        'The fee is paid, and another payment of the request is owed back (due) or was given back (partial or refunded): paid twice, or an old amount paid before the fee was corrected. Same fields as refund; null otherwise',
    }),
    appeal: z
      .object({
        grounds: z.string(),
        filedAt: z.string(),
        state: z.enum(['open', 'granted', 'denied']),
        decision: z.string().nullable(),
        decidedAt: z.string().nullable(),
      })
      .nullable(),
    service_key: z.string(),
    service_version: z.number().int(),
    item: z.string(),
    barangay: z.string(),
    barangay_id: z.string(),
    source: z.enum(['Mobile App', 'Barangay Encoder', 'Imported']),
    claim_code: z
      .string()
      .nullable()
      .meta({ description: 'Only while the request waits at Mark to Release; null once Released or Rejected (E2E2-06)' }),
    claim_code_expires_at: z.string().nullable(),
    pickup: z.string().nullable(),
    appeal_until: z
      .string()
      .nullable()
      .meta({ description: 'Last day (YYYY-MM-DD, Manila) to appeal a rejection; null when it cannot be appealed' }),
    fee_assessed: z.boolean().meta({
      description:
        'v1.1.5: true once the office set the fee for this request (POST /staff/requests/{id}/fee); `fee` then holds the assessed amount, not the catalog fee',
    }),
    fee_centavos: z.number().int().nullable().meta({
      description:
        'v1.1.5: the fee as it stands, in centavos; null while a fee "Assessed by the office" is not set yet, and for free requests',
    }),
    amount_due_centavos: z.number().int().nullable().meta({
      description:
        'v1.1.5: still to pay, in centavos: null while the fee is not set, 0 when free or already receipted. BE-11: also 0 once the request is closed unpaid (Cancelled, Rejected…): nothing is to be paid on it',
    }),
    amount_due: z.string().nullable().meta({
      description:
        'v1.1.5: `amount_due_centavos` formatted, always with two decimals (e.g. "₱1,250.00", "₱0.00"); null while the fee is not set',
    }),
    payment_instructions: z.string().nullable().meta({
      description:
        'v1.1.5: for an unpaid Onsite fee of an open request, what to do at the counter (amount, office, reference). Null otherwise (BE-11: also null once the request is closed).',
    }),
    fee_status: z.enum(['free', 'awaiting_assessment', 'due', 'paid', 'closed']).meta({
      description:
        'v1.1.5: free; awaiting_assessment (the office has not set the fee yet: do not show the catalog fee); due; paid (receipt issued). BE-11: closed, the request closed (Cancelled, Rejected…) before it was paid: nothing is due and it can no longer be paid (409 REQUEST_CLOSED)',
    }),
    amount_approved_centavos: z.number().int().nullable().meta({
      description: 'Tulong: the amount the office approved, in centavos; null when none was recorded or the approval no longer stands',
    }),
    amount_approved: z.string().nullable().meta({ description: '`amount_approved_centavos` formatted (e.g. "₱5,000.00")' }),
    amount_released_centavos: z.number().int().nullable().meta({
      description: 'Tulong: the amount handed over at release, in centavos; null until released, or when none was recorded',
    }),
    amount_released: z.string().nullable().meta({ description: '`amount_released_centavos` formatted (e.g. "₱4,500.00")' }),
    released_as: z.enum(['Cash', 'Goods', 'Service']).nullable().meta({ description: 'Tulong: how it was given; null until released' }),
    version: z.number().int(),
  })
  .meta({
    id: 'ServiceRequest',
    description:
      'The mobile ServiceRequest JSON (ServiceRequest.fromJson keys); snake_case keys are server extras. Attachment files open via GET /files/{id}/url.',
  });

const IdParams = z.object({ id: z.string().min(1).meta({ description: 'Request id or reference number' }) });

export const requestRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/citizen/requests',
    {
      schema: {
        tags: ['requests'],
        operationId: 'submitRequest',
        summary: 'File a Dokyu request or Tulong application',
        description: [
          'Verified residents only (403 VERIFICATION_REQUIRED). Idempotent on `client_uuid`: a replay returns the same request with 200.',
          'Answers are validated against the pinned form spec (visibleWhen, required, types; derivedAge is computed). The applicant details on the first step (applicantFullName, applicantBarangay, applicantPurok, applicantContact, applicantEmail) may be sent in `form_fields`; staff see them as `contact`, and a mobile number that is not a PH mobile is 400 FORM_INVALID. Attach uploads (purpose requirement) or reuse a file already submitted (`reuse: true`).',
          'BE-11: every mandatory requirement that is a document needs a file in `attachments` (as the app asks): not one the office marked optional, not optional by its wording ("if applicable", "if available", "if any"), and not a staff step or the record details written in Purpose ("Brief interview…", "case study", "case assessment", "Details of the record being requested"). Missing: 400 VALIDATION_FAILED, `details[]` one `{path: "/attachments", field: "attachments", requirement, message}` per missing requirement. A guest (no token) gets 401 before the body is checked.',
          'Errors: 400 FORM_INVALID / UNKNOWN_REQUIREMENT / PAYMENT_METHOD_REQUIRED / VALIDATION_FAILED, 409 SERVICE_CLOSED / NOT_ELIGIBLE / TULONG_ACTIVE / TULONG_ACTIVE_APPLICATION / TULONG_RECEIVED / FORM_OUTDATED. For Tulong, TULONG_ACTIVE_APPLICATION means the latest application is Approved or Mark to Release (not yet released); TULONG_RECEIVED means it is Released or Completed; TULONG_ACTIVE means it is still open before approval. All three refuse the new application and carry `details.request_id` and `details.reference`.',
        ].join(' '),
        security: bearer,
        body: z.object({
          client_uuid: z.uuid(),
          service_key: z.string().min(1),
          service_version: z.number().int().min(1).optional(),
          purpose: z.string().max(500).optional(),
          form_fields: z.record(z.string(), z.unknown()).optional(),
          attachments: z
            .array(z.object({ requirement: z.string().min(1), file_id: z.uuid(), reuse: z.boolean().optional() }))
            .max(20)
            .optional(),
          payment_method: z.enum(['GCash', 'Maya', 'Onsite']).optional(),
          citizen_remarks: z.string().max(1000).optional(),
        }),
        response: { 200: MobileServiceRequest, 201: MobileServiceRequest, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const { replay, request } = await submitRequest(req, req.body);
      return reply.code(replay ? 200 : 201).send(request);
    },
  );

  app.get(
    '/citizen/requests',
    {
      schema: {
        tags: ['requests'],
        operationId: 'listMyRequests',
        summary: 'My requests (newest first)',
        security: bearer,
        querystring: z.object({ kind: z.enum(['dokyu', 'tulong']).optional(), status: z.string().optional() }),
        response: { 200: z.object({ items: z.array(MobileServiceRequest) }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => listMyRequests(req, req.query),
  );

  app.get(
    '/citizen/requests/:id',
    {
      schema: {
        tags: ['requests'],
        operationId: 'getMyRequest',
        summary: 'One of my requests, with the form it was filed with',
        security: bearer,
        params: IdParams,
        response: {
          200: MobileServiceRequest.extend({ form: z.object({ steps: z.array(z.unknown()) }) }),
          ...errorResponses(401, 403, 404),
        },
      },
    },
    async (req) => getMyRequest(req, req.params.id),
  );

  app.get(
    '/citizen/requests/:id/output',
    {
      schema: {
        tags: ['requests'],
        operationId: 'getMyRequestOutput',
        summary: 'The output document of my released Dokyu request (PDF)',
        description:
          'A local PDF, watermarked SAMPLE until the LGU approves its seal (OUTPUT_SEAL_APPROVED). 409 OUTPUT_NOT_READY before release; 409 NO_OUTPUT for Tulong.',
        security: bearer,
        params: IdParams,
        response: { 200: z.any().meta({ description: 'application/pdf' }), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const { user, account } = await requireCitizen(req);
      const { store, outputs } = req.server.deps;
      const r = await myRequest(store, user.id, req.params.id);
      assertOutput(r);
      const definition = await definitionAt(store, r.service_key, r.service_version);
      const ind = await store.run((tx) => ensureIndividual(tx, account));
      const pdf = Buffer.from(
        await outputs.render({
          request: r,
          definition,
          resident: { name: r.applicant_name, purok: ind.sitio_purok, barangay: r.barangay },
          sealApproved: req.server.config.OUTPUT_SEAL_APPROVED,
        }),
      );
      return reply
        .header('content-type', 'application/pdf')
        .header('content-length', pdf.length)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', `inline; filename="${outputFileName(r, req.server.deps.clock.now())}"`)
        .send(pdf);
    },
  );

  app.put(
    '/citizen/requests/:id/details',
    {
      schema: {
        tags: ['requests'],
        operationId: 'correctMyRequestDetails',
        summary: 'Correct the details I typed, when the office flagged them',
        description:
          'For a flagged requirement whose `answer` is `text` (the record details typed in Purpose). Saves the new purpose and resolves that flag; the status stays Under Review until you resubmit. 409 NOT_FLAGGED when it is not flagged now, 409 NOT_UNDER_REVIEW in any other status, 400 NOT_TEXT for a requirement met by a file.',
        security: bearer,
        params: IdParams,
        body: z.object({ requirement: z.string().min(1).max(500), purpose: z.string().trim().min(1).max(500) }),
        response: { 200: MobileServiceRequest, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => correctMyDetails(req, req.params.id, req.body),
  );

  app.post(
    '/citizen/requests/:id/cancel',
    {
      schema: {
        tags: ['requests'],
        operationId: 'cancelMyRequest',
        summary: 'Cancel my request',
        description:
          'Allowed while the status allows it (status_labels.allows_citizen_cancel: Submitted, Pending Review, Under Verification, Under Review, Resubmitted…); otherwise 409 CANNOT_CANCEL.',
        security: bearer,
        params: IdParams,
        body: z.object({ reason: z.string().max(300).optional() }).optional(),
        response: { 200: MobileServiceRequest, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => cancelMyRequest(req, req.params.id, req.body?.reason),
  );
};
