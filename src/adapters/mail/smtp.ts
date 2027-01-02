import { createTransport } from 'nodemailer';
import type { MailMessage, MailSender } from '../../ports/mail.ts';

/** The one call this adapter makes on a nodemailer transport; tests pass a fake and never open a connection. */
export interface SmtpTransport {
  sendMail(mail: { from: { name: string; address: string }; to: string; subject: string; text: string; html: string }): Promise<unknown>;
}

interface SmtpOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  fromEmail: string;
  fromName: string;
  transport?: SmtpTransport;
}

/**
 * MAIL_PROVIDER=smtp (Kim, 2 Jan 2027): the server sends each email itself through an SMTP server, on staging the
 * Milagros Gmail account (smtp.gmail.com, port 587, the address and an app password). Port 465 uses TLS from the start;
 * any other port must upgrade with STARTTLS. Idempotency: one send per `id` per process (a second call with the same id
 * waits on the first one, and a failed one can be tried again). Never logs or returns the password, the address or the
 * body; a failure is a short code (SMTP_AUTH_REJECTED, SMTP_UNAVAILABLE).
 */
export class SmtpMail implements MailSender {
  readonly kind = 'smtp' as const;
  private readonly sent = new Map<string, Promise<void>>();
  private readonly transport: SmtpTransport;
  constructor(private readonly options: SmtpOptions) {
    if (!options.host || !options.user || !options.password) throw new Error('SMTP needs a host, a login and a password');
    if (!options.fromEmail) throw new Error('SMTP needs a sender address');
    this.transport =
      options.transport ??
      createTransport({
        host: options.host,
        port: options.port,
        secure: options.port === 465,
        requireTLS: options.port !== 465,
        auth: { user: options.user, pass: options.password },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
  }

  send(id: string, message: MailMessage): Promise<void> {
    const prior = this.sent.get(id);
    if (prior) return prior;
    const attempt = this.issue(message).catch((err: unknown) => {
      this.sent.delete(id);
      throw err;
    });
    this.sent.set(id, attempt);
    if (this.sent.size > 10000) this.sent.delete(this.sent.keys().next().value!);
    return attempt;
  }

  private async issue(message: MailMessage): Promise<void> {
    // Only a short code leaves this adapter: the server's reply can quote the address or the login.
    const failure = await this.transport
      .sendMail({
        from: { name: this.options.fromName, address: this.options.fromEmail },
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      })
      .then(
        () => null,
        (err: { code?: unknown; responseCode?: unknown }) =>
          err?.code === 'EAUTH' || err?.responseCode === 535 ? 'SMTP_AUTH_REJECTED' : 'SMTP_UNAVAILABLE',
      );
    if (failure) throw new Error(failure);
  }
}
