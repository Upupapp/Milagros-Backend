import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import type { MailMessage, MailSender } from '../../ports/mail.ts';

export { BrevoMail } from './brevo.ts';

/** MAIL_PROVIDER=none: nothing can be sent. */
export class UnavailableMail implements MailSender {
  readonly kind = 'none' as const;
  async send(): Promise<void> {
    throw new Error('MAIL_UNAVAILABLE');
  }
}

/** MAIL_PROVIDER=log (local and tests): keeps what would have been sent; nothing leaves the server. */
export class LogMail implements MailSender {
  readonly kind = 'log' as const;
  readonly sent: (MailMessage & { id: string })[] = [];
  async send(id: string, message: MailMessage): Promise<void> {
    if (this.sent.some((m) => m.id === id)) return;
    this.sent.push({ id, ...message });
    if (this.sent.length > 200) this.sent.shift();
  }
}

/** The one Firestore write the extension adapter makes; tests pass a fake. */
export interface MailQueueWriter {
  create(id: string, data: { to: string; message: { subject: string; text: string; html: string } }): Promise<void>;
}

/**
 * MAIL_PROVIDER=firebase-trigger-email: one document `{to, message: {subject, text, html}}` per email in the collection
 * the Firebase "Trigger Email from Firestore" extension watches; the extension sends it through the SMTP account set at
 * install time and writes `delivery.state` back to the document. Created with `create()` under the caller's id, so the
 * same email is never queued twice (an existing document counts as sent). Never logs the address or the body.
 */
export class FirebaseTriggerEmail implements MailSender {
  readonly kind = 'firebase-trigger-email' as const;
  constructor(private readonly writer: MailQueueWriter) {}
  async send(id: string, message: MailMessage): Promise<void> {
    try {
      await this.writer.create(id, { to: message.to, message: { subject: message.subject, text: message.text, html: message.html } });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 6 || code === 'already-exists' || /ALREADY_EXISTS/.test(String((err as Error).message))) return;
      throw err;
    }
  }
}

/** Uses the runtime's Google credentials (the staging Admin SDK identity needs Firestore write access). */
export function createFirebaseTriggerEmail(projectId: string, collection: string): FirebaseTriggerEmail {
  const name = `milagros-mail-${projectId}`;
  const app = getApps().find((a) => a.name === name) ?? initializeApp({ projectId, credential: applicationDefault() }, name);
  const db = getFirestore(app);
  return new FirebaseTriggerEmail({
    create: async (id, data) => {
      await db.collection(collection).doc(id).create(data);
    },
  });
}
