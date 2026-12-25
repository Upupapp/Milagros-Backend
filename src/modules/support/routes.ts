import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { PROBLEM_CATEGORIES } from '../../data/collections.ts';
import { errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery } from '../../lib/http-schemas.ts';
import {
  closeProblem,
  createFaq,
  createPrivacyRequest,
  deleteFaq,
  movePrivacyRequest,
  myPrivacyRequests,
  myProblems,
  privacyResidents,
  publicFaq,
  recordPrivacyRequest,
  replyProblem,
  staffFaq,
  staffPrivacyRequest,
  staffPrivacyRequests,
  staffProblem,
  staffProblems,
  submitProblem,
  updateFaq,
  writeBack,
} from './service.ts';
import { privacyContact, privacySettings, putPrivacySettings } from './privacy-settings.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['support'];
const Params = z.object({ id: z.string().min(1) });
const Reply = z.object({ id: z.string(), by: z.string(), text: z.string(), at: z.string() });
const Report = z
  .object({
    id: z.string(),
    ref: z.string(),
    category: z.enum(PROBLEM_CATEGORIES),
    screen: z.string().nullable(),
    text: z.string(),
    status: z.enum(['New', 'Replied', 'Closed']),
    status_label: z.string(),
    replies: z.array(Reply),
    messages: z.array(z.object({ from: z.enum(['you', 'office']), text: z.string(), at: z.string() })).meta({
      description:
        'SUP-09: everything written after the report itself, oldest first: `office` staff, `you` the resident who sent the report',
    }),
    can_write_back: z.boolean().meta({ description: 'The resident may write back now (a replied or closed report)' }),
    created_at: z.string(),
    closed_at: z.string().nullable(),
    closing_note: z.string().nullable().meta({
      description:
        'BE-18: the note the staff member who closed it left for the resident; null while open, and on reports closed before BE-18',
    }),
  })
  .meta({ id: 'ProblemReport' });
const StaffReport = Report.extend({
  closed_by: z.string().nullable().meta({ description: 'BE-18: who closed it (their portal name)' }),
  name: z.string(),
  barangay: z.string(),
  about: z.string(),
  app_version: z.string().nullable(),
  version: z.number().int().meta({ description: 'Send it back as `expected_version` when replying' }),
}).meta({ id: 'StaffProblemReport' });
const Faq = z
  .object({
    id: z.string(),
    section: z.string(),
    question: z.string(),
    answer: z.string(),
    status: z.enum(['Published', 'Draft']),
    sort: z.number().int(),
    edited_by: z.string().nullable(),
    updated_at: z.string(),
    version: z.number().int(),
  })
  .meta({ id: 'FaqEntry' });
const PStatus = z.enum(['Pending Review', 'Under Verification', 'Released', 'Rejected']);
const Erasure = z.object({
  erased: z.record(z.string(), z.number()),
  kept: z.array(z.object({ record: z.string(), label: z.string(), count: z.number().int(), reason: z.string() })),
  profile_anonymised: z.boolean(),
});
const Privacy = z
  .object({
    id: z.string(),
    ref: z.string(),
    type: z.enum(['access', 'correct', 'delete']),
    type_label: z.string(),
    details: z.string().nullable(),
    status: PStatus,
    status_label: z.string(),
    due_at: z.string(),
    export_file_id: z.string().nullable(),
    erasure: Erasure.nullable(),
    history: z.array(z.object({ status: PStatus, by: z.string(), at: z.string(), note: z.string().nullable() })),
    created_at: z.string(),
    completed_at: z.string().nullable(),
    received_via: z
      .enum(['app', 'email', 'counter'])
      .meta({ description: 'S1: sent in the app, or recorded by staff from an e-mail or at the counter' }),
  })
  .meta({ id: 'PrivacyRequest' });
const PrivacySettings = z
  .object({
    officer_name: z.string().nullable(),
    office_email: z.string().nullable(),
    office_phone: z.string().nullable(),
    in_app_requests: z.boolean().meta({ description: 'The app lets residents send privacy requests and shows the officer' }),
    version: z.number().int().meta({ description: '0 before the first save; send it back as `expected_version`' }),
    updated_at: z.string().nullable(),
    updated_by: z.string().nullable(),
    can_edit: z.boolean(),
  })
  .meta({ id: 'PrivacySettings' });
/** A detail of the officer; blank or null clears it. */
const Detail = (max: number, ok: (v: string) => boolean, message: string) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((v) => v === '' || ok(v), message)
    .nullable();
const StaffPrivacy = Privacy.extend({
  name: z.string(),
  barangay: z.string(),
  handled_by: z.string(),
  overdue: z.boolean(),
  recorded_by: z.string().nullable().meta({ description: 'S1: who recorded it for the resident; null when sent in the app' }),
}).meta({
  id: 'StaffPrivacyRequest',
});
const Note = (min: number, label: string) =>
  z.object({ note: z.string().trim().min(min, `${label} (at least ${min} characters)`).max(1000) });

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- residents
  app.post(
    '/citizen/problem-reports',
    {
      schema: {
        tags,
        operationId: 'reportProblem',
        summary: 'Report a problem from Help and Support (idempotent by client_uuid)',
        security: bearer,
        description: 'Any registered resident. Replaces the app\'s "Saved on this device". Do not include passwords or ID numbers.',
        body: z.object({
          client_uuid: z.uuid(),
          category: z.enum(PROBLEM_CATEGORIES),
          screen: z.string().max(60).nullable().optional(),
          text: z.string().trim().min(10).max(2000),
          app_version: z.string().max(40).optional(),
        }),
        response: { 200: Report, 201: Report, ...errorResponses(400, 401, 403) },
      },
    },
    async (req, reply) => {
      const r = await submitProblem(req, req.body);
      return reply.code(r.created ? 201 : 200).send(r.dto);
    },
  );
  app.get(
    '/citizen/problem-reports',
    {
      schema: {
        tags,
        operationId: 'listMyProblemReports',
        summary: 'My problem reports with staff replies',
        security: bearer,
        response: { 200: z.object({ items: z.array(Report) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myProblems(req),
  );
  app.post(
    '/citizen/problem-reports/:id/messages',
    {
      schema: {
        tags,
        operationId: 'writeBackOnProblemReport',
        summary: 'Write back on my report after a reply or after it was closed; it goes back to the office',
        description:
          'The report is New (Sent) again and staff get it back in their queue. 409 REPORT_WAITING while it already waits for an answer; the same message sent again answers with the report as it is.',
        security: bearer,
        params: Params,
        body: z.object({ message: z.string().trim().min(10).max(2000) }),
        response: { 200: Report, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => writeBack(req, req.params.id, req.body.message),
  );
  app.get(
    '/faq',
    {
      schema: {
        tags,
        operationId: 'getFaq',
        summary: 'Published Help & FAQ answers, by section',
        querystring: z.object({ q: z.string().max(100).optional() }),
        response: {
          200: z.object({
            sections: z.array(
              z.object({ section: z.string(), items: z.array(z.object({ id: z.string(), question: z.string(), answer: z.string() })) }),
            ),
          }),
          ...errorResponses(400),
        },
      },
    },
    async (req) => publicFaq(req.server.deps, req.query),
  );
  app.post(
    '/citizen/privacy-requests',
    {
      schema: {
        tags,
        operationId: 'createPrivacyRequest',
        summary: 'Ask for a copy of my data, a correction, or deletion (RA 10173)',
        security: bearer,
        body: z.object({ type: z.enum(['access', 'correct', 'delete']), details: z.string().max(2000).nullable().optional() }),
        response: { 201: Privacy, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createPrivacyRequest(req, req.body)),
  );
  app.get(
    '/citizen/privacy-requests',
    {
      schema: {
        tags,
        operationId: 'listMyPrivacyRequests',
        summary: 'My privacy requests (a released copy links its zip file)',
        security: bearer,
        response: { 200: z.object({ items: z.array(Privacy) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myPrivacyRequests(req),
  );
  app.get(
    '/privacy-contact',
    {
      schema: {
        tags,
        operationId: 'getPrivacyContact',
        summary: 'Whether the app takes privacy requests, and the Data Protection Officer to contact',
        description: 'S1: public, no sign-in. `officer` is null while the LGU has not turned requests in the app on.',
        response: {
          200: z.object({
            in_app_requests: z.boolean(),
            officer: z.object({ name: z.string(), email: z.string(), phone: z.string() }).nullable(),
          }),
        },
      },
    },
    async (req) => privacyContact(req),
  );
  app.delete(
    '/citizen/account',
    {
      schema: {
        tags,
        operationId: 'requestAccountDeletion',
        summary: 'Ask to delete my account and data (files a deletion privacy request)',
        security: bearer,
        description:
          'Nothing is deleted at once: staff confirm identity first. On completion sign-in is closed, consent-based data is erased, and records under a retention rule are kept until their period ends.',
        body: z
          .object({ reason: z.string().max(2000).optional() })
          .nullable()
          .optional(),
        response: { 202: Privacy, ...errorResponses(401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(202).send(await createPrivacyRequest(req, { type: 'delete', details: req.body?.reason ?? null })),
  );

  // ---- staff
  app.get(
    '/staff/problem-reports',
    {
      schema: {
        tags,
        operationId: 'staffListProblemReports',
        summary: 'Problem reports in my barangays',
        security: bearer,
        querystring: z.object({ status: z.enum(['New', 'Replied', 'Closed']).optional(), barangay: z.string().optional() }),
        response: {
          200: z.object({ counts: z.record(z.string(), z.number()), items: z.array(StaffReport) }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => staffProblems(req, req.query),
  );
  app.get(
    '/staff/problem-reports/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetProblemReport',
        summary: 'One problem report (id or PR- ref)',
        security: bearer,
        params: Params,
        response: { 200: StaffReport, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffProblem(req, req.params.id),
  );
  app.post(
    '/staff/problem-reports/:id/reply',
    {
      schema: {
        tags,
        operationId: 'replyProblemReport',
        summary: 'Reply to the resident (Reply); it lands in their inbox',
        security: bearer,
        params: Params,
        description:
          '409 VERSION_CONFLICT when `expected_version` is given and someone else answered since; 409 REPORT_CLOSED on a closed report. Nothing is sent then.',
        body: z.object({ text: z.string().trim().min(10).max(2000), expected_version: ExpectedVersion }),
        response: { 200: StaffReport, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => replyProblem(req, req.params.id, req.body.text, req.body.expected_version),
  );
  app.post(
    '/staff/problem-reports/:id/close',
    {
      schema: {
        tags,
        operationId: 'closeProblemReport',
        summary: 'Close a new or replied report with a note the resident sees (Close; BE-18: the MIO and the Super Admin)',
        security: bearer,
        params: Params,
        description:
          'BE-22 (owner, 18 Nov 2026): a report with no reply yet (New) can be closed too; its closing note is then the only answer the resident reads, so `note` is required for it (400 VALIDATION_FAILED, `details[].path` `/note`). A replied report closes with or without a note, as before. A closed report: 409 INVALID_TRANSITION.',
        body: z
          .object({
            note: z.string().trim().min(5, 'A closing note for the resident (at least 5 characters)').max(500).optional().meta({
              description:
                'BE-18: shown to the resident on the report (My reports) and in the closing notice. 5 to 500 characters. BE-22: required when the report has no reply (New); optional on a replied report (the portal always sends one)',
            }),
          })
          .nullish(),
        response: { 200: StaffReport, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => closeProblem(req, req.params.id, req.body?.note),
  );

  app.get(
    '/staff/faq',
    {
      schema: {
        tags,
        operationId: 'staffListFaq',
        summary: 'All FAQ entries, drafts included',
        security: bearer,
        response: { 200: z.object({ counts: z.record(z.string(), z.number()), items: z.array(Faq) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => staffFaq(req),
  );
  const FaqBody = z.object({
    section: z.string().trim().min(2).max(60),
    question: z.string().trim().min(5).max(200),
    answer: z.string().trim().min(5).max(4000),
    status: z.enum(['Published', 'Draft']).optional(),
    sort: z.number().int().min(0).max(100000).optional(),
  });
  app.post(
    '/staff/faq',
    {
      schema: {
        tags,
        operationId: 'createFaq',
        summary: 'Add a question (Reply)',
        security: bearer,
        description:
          '409 DUPLICATE_QUESTION when the question already exists (also on edit). A section that differs only in capitals joins the existing one.',
        body: FaqBody,
        response: { 201: Faq, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createFaq(req, req.body)),
  );
  app.patch(
    '/staff/faq/:id',
    {
      schema: {
        tags,
        operationId: 'updateFaq',
        summary: 'Edit, publish or unpublish a question (Reply)',
        security: bearer,
        params: Params,
        body: FaqBody.partial().extend({ expected_version: ExpectedVersion }),
        response: { 200: Faq, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateFaq(req, req.params.id, req.body),
  );
  app.delete(
    '/staff/faq/:id',
    {
      schema: {
        tags,
        operationId: 'deleteFaq',
        summary: 'Remove a question (Reply)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: z.object({ deleted: z.literal(true) }), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deleteFaq(req, req.params.id, req.query.expected_version),
  );

  app.get(
    '/staff/privacy-requests',
    {
      schema: {
        tags,
        operationId: 'staffListPrivacyRequests',
        summary: 'Privacy requests in my barangays (RA 10173)',
        security: bearer,
        querystring: z.object({ status: PStatus.optional() }),
        response: {
          200: z.object({ note: z.string(), counts: z.record(z.string(), z.number()), items: z.array(StaffPrivacy) }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => staffPrivacyRequests(req, req.query),
  );
  app.get(
    '/staff/privacy-settings',
    {
      schema: {
        tags,
        operationId: 'getPrivacySettings',
        summary: 'The Data Protection Officer and the switch for requests in the app (View on Privacy requests)',
        security: bearer,
        response: { 200: PrivacySettings, ...errorResponses(401, 403) },
      },
    },
    async (req) => privacySettings(req),
  );
  app.put(
    '/staff/privacy-settings',
    {
      schema: {
        tags,
        operationId: 'putPrivacySettings',
        summary: 'Change the officer and the switch (Super Admin only)',
        description:
          "S1. 400 OFFICER_DETAILS_REQUIRED (`details.missing`) when requests in the app are on and the officer's name, e-mail or phone is empty. 403 SUPER_ADMIN_ONLY. While the switch is off the app hides its buttons; requests an installed app still sends are taken as before.",
        security: bearer,
        body: z.object({
          officer_name: Detail(120, (v) => v.length >= 2, "Write the officer's full name"),
          office_email: Detail(200, (v) => z.email().safeParse(v).success, 'Office email: write a valid address'),
          office_phone: Detail(30, (v) => /^[\d\s+()-]{7,}$/.test(v), 'Office phone: 7 to 30 digits, spaces, +, ( ) or -'),
          in_app_requests: z.boolean(),
          expected_version: z.number().int().min(0),
        }),
        response: { 200: PrivacySettings, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req) => putPrivacySettings(req, req.body),
  );
  app.get(
    '/staff/privacy-requests/residents',
    {
      schema: {
        tags,
        operationId: 'searchPrivacyResidents',
        summary: 'Residents a privacy request can be recorded for (Reply; at most 10)',
        description:
          'S1: by name, resident number or mobile number. Only residents of your barangays with an open app account. The mobile number is masked.',
        security: bearer,
        querystring: z.object({ q: z.string().trim().min(3).max(100) }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                barangay: z.string(),
                resident_no: z.string(),
                mobile_masked: z.string().meta({ description: 'As "09XX XXX 9002"; empty without a number' }),
              }),
            ),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => privacyResidents(req, req.query.q),
  );
  app.post(
    '/staff/privacy-requests',
    {
      schema: {
        tags,
        operationId: 'recordPrivacyRequest',
        summary: 'Record a request a resident made by e-mail or at the counter (Reply)',
        description:
          'S1: it then follows the same steps as one sent in the app, and the resident is told. 404 for no such resident or one outside your barangays. 409: PRIVACY_REQUEST_OPEN (`ref`, `id`), ACCOUNT_CLOSED.',
        security: bearer,
        body: z.object({
          resident_id: z.string().min(1),
          type: z.enum(['access', 'correct', 'delete']),
          details: z.string().max(2000).nullable().optional().meta({ description: 'Required for `correct`: at least 10 characters' }),
          received_via: z.enum(['email', 'counter']),
        }),
        response: { 201: StaffPrivacy, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await recordPrivacyRequest(req, req.body)),
  );
  app.get(
    '/staff/privacy-requests/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetPrivacyRequest',
        summary: 'One privacy request (id or DP- ref)',
        security: bearer,
        params: Params,
        response: { 200: StaffPrivacy, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffPrivacyRequest(req, req.params.id),
  );
  app.post(
    '/staff/privacy-requests/:id/verify',
    {
      schema: {
        tags,
        operationId: 'verifyPrivacyRequest',
        summary: "Confirm the resident's identity (Reply): Pending Review → Under Verification",
        security: bearer,
        params: Params,
        body: Note(5, 'Say how the identity was confirmed'),
        response: { 200: StaffPrivacy, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => movePrivacyRequest(req, req.params.id, 'verify', req.body.note),
  );
  app.post(
    '/staff/privacy-requests/:id/complete',
    {
      schema: {
        tags,
        operationId: 'completePrivacyRequest',
        summary: 'Record what was done (Close): Under Verification → Released',
        security: bearer,
        params: Params,
        body: Note(10, 'Say what was done and how the resident was told'),
        description:
          "Access: a zip of the resident's data is built by a job and linked as `export_file_id`. Delete: a job closes the account and erases what the retention rules allow, recording what was kept and why.",
        response: { 200: StaffPrivacy, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => movePrivacyRequest(req, req.params.id, 'complete', req.body.note),
  );
  app.post(
    '/staff/privacy-requests/:id/decline',
    {
      schema: {
        tags,
        operationId: 'declinePrivacyRequest',
        summary: 'Decline with a reason the resident reads (Close): from Pending Review or Under Verification',
        security: bearer,
        params: Params,
        body: Note(10, 'Give the reason'),
        response: { 200: StaffPrivacy, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => movePrivacyRequest(req, req.params.id, 'decline', req.body.note),
  );
};
