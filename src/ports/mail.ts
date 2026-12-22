/** One email the server sends (sign-up codes, 15 Dec 2026). */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Sends email. `id` is the caller's idempotency key: sending the same id twice never makes a second email.
 * Rejects when the email could not be handed over.
 */
export interface MailSender {
  readonly kind: 'none' | 'log' | 'firebase-trigger-email' | 'brevo';
  send(id: string, message: MailMessage): Promise<void>;
}
