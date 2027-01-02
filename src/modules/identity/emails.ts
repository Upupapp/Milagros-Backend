/**
 * The emails the server writes to people: the sign-up code, the code for a new password, and the staff link to choose a
 * password. One look for all three, in the Milagros green (Kim, 2 Jan 2027). Tables and inline styles only: mail apps drop the rest.
 */
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0"';
const FONT = 'font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937';

/** `title` is plain text; `body` is HTML that is already safe. */
function layout(title: string, body: string): string {
  return (
    `<table ${TABLE} bgcolor="#f2f7ec" style="background:#f2f7ec"><tr><td align="center" style="padding:24px 12px">` +
    `<table ${TABLE} bgcolor="#ffffff" style="max-width:480px;background:#ffffff;border:1px solid #c2dda8;border-radius:14px;` +
    `border-collapse:separate;overflow:hidden;${FONT}">` +
    `<tr><td bgcolor="#347800" style="background:#347800;padding:20px 24px;color:#ffffff">` +
    `<div style="font-size:20px;font-weight:bold">Milagros, Masbate</div><div style="font-size:14px">${escape(title)}</div></td></tr>` +
    `<tr><td style="padding:24px">${body}</td></tr>` +
    `<tr><td bgcolor="#e1eed4" style="background:#e1eed4;padding:12px 24px;font-size:13px;color:#245500">` +
    `This email was sent automatically. Please do not reply.</td></tr></table></td></tr></table>`
  );
}

const first = (html: string) => `<p style="margin:0 0 14px">${html}</p>`;
const next = (html: string) => `<p style="margin:14px 0 0">${html}</p>`;
const small = (html: string) => `<p style="margin:14px 0 0;color:#4b5563;font-size:14px">${html}</p>`;
const codeBox = (code: string) =>
  `<table ${TABLE}><tr><td align="center" bgcolor="#f2f7ec" style="background:#f2f7ec;border:1px solid #c2dda8;border-radius:10px;` +
  `padding:16px 8px;font-size:32px;font-weight:bold;letter-spacing:8px;color:#245500">${escape(code)}</td></tr></table>`;
const button = (label: string, link: string) =>
  `<table ${TABLE}><tr><td align="center" bgcolor="#347800" style="background:#347800;border-radius:10px">` +
  `<a href="${escape(link)}" style="display:block;padding:14px 16px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none">` +
  `${escape(label)}</a></td></tr></table>`;

export function signupCodeMail(code: string, minutes: number) {
  const ignore = 'If you did not try to create an account, you can ignore this email. Never share this code with anyone.';
  return {
    subject: `${code} is your Milagros sign-up code`,
    text:
      `Your Milagros, Masbate sign-up code is ${code}.\n\n` +
      `Enter it in the app to confirm your email. It expires in ${minutes} minutes.\n\n${ignore}`,
    html: layout(
      'Your sign-up code',
      first('Enter this code in the app to confirm your email:') +
        codeBox(code) +
        next(`It expires in <b>${minutes} minutes</b>.`) +
        small(ignore),
    ),
  };
}

export function passwordCodeMail(code: string, minutes: number) {
  const ignore = 'If you did not ask for this, ignore this email: your password stays as it is. Never share this code with anyone.';
  return {
    subject: `${code} is your Milagros code for a new password`,
    text: `Your Milagros, Masbate code for a new password is ${code}.\n\nEnter it in the app. It expires in ${minutes} minutes.\n\n${ignore}`,
    html: layout(
      'Your code for a new password',
      first('Enter this code in the app to choose a new password:') +
        codeBox(code) +
        next(`It expires in <b>${minutes} minutes</b>.`) +
        small(ignore),
    ),
  };
}

export function staffLinkMail(name: string, link: string) {
  const how = 'The link works once, for 24 hours. If it no longer works, ask the Super Admin for a new one.';
  const ignore = 'If you do not work at the Municipality of Milagros, ignore this email.';
  return {
    subject: 'Choose your password for the Milagros admin portal',
    text: `Hello ${name},\n\nChoose your password for the Milagros admin portal:\n${link}\n\n${how}\n\n${ignore}`,
    html: layout(
      'Admin portal',
      first(`Hello ${escape(name)},`) +
        first('Choose your password for the Milagros admin portal:') +
        button('Choose my password', link) +
        next(how) +
        small(ignore),
    ),
  };
}
