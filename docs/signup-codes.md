# Sign-up codes (email or mobile)

Kim's decision, 15 Dec 2026. Before an account is made, the person proves the email **or** the mobile number they are
registering with a 6-digit code, and chooses where the code goes. In the app, a **Verification code** field sits under
Email with **Verify** beside it; **Send code** opens a pop-up to pick **Text message** or **Email**.

## Flow

| Step | Email | Text message |
|---|---|---|
| Send | `POST /citizen/register/email-code {email}`: the server makes the code and emails it (MAIL_PROVIDER) | The app asks Firebase on the device (`verifyPhoneNumber`); Firebase texts the code |
| Check | `POST /citizen/register/email-code/verify {challenge_id, code}` | The app confirms the code with Firebase, then `POST /citizen/register/phone-proof {phone_token, mobile}` |
| Result | `contact_token` (one hour) | `contact_token` (one hour) |
| Sign up | `POST /citizen/register {..., contact_token}` | same |

Email codes: 5 minutes, 5 wrong tries, single use, one send per address per 60 seconds, plus the auth rate limits.
The code is never stored: the challenge id is a signed token holding a keyed hash of it. Wrong tries and resend waits
are kept in the server process, so a restart only means asking for a new code. Text-message codes are Firebase's own
(expiry, resend and abuse limits); the server checks the resulting Firebase ID token with the Admin SDK and that it
names the mobile in the sign-up details.

The pass (`contact_token`) lasts an hour, longer than the 10-minute Firebase token, because the resident verifies on
the first sign-up step and submits several steps later.

A sign-up with a text-message pass stores the mobile as the account's verified number (`mobile_verified: true`, the
same record as Profile › Mobile number). If another active account already holds that number verified, the account is
still made and the number stays unverified, to verify later from Profile.

## Settings

- `SIGNUP_CONTACT_VERIFICATION=required` makes the pass mandatory. Default `off`: a pass is checked only when sent.
- `MAIL_PROVIDER=brevo` (Kim, 22 Dec 2026), with `BREVO_API_KEY` and `MAIL_FROM_EMAIL` (and `MAIL_FROM_NAME`, default
  `Milagros, Masbate`): the server sends each email itself through Brevo's transactional API. The sender must be verified
  in Brevo, or be on a domain authenticated there; Brevo rewrites a free address such as Gmail to one of its own domains,
  so codes from a Gmail sender may land in spam. If Brevo restricts the API key to known addresses, add the server's
  address under Security › Authorised IPs. Brevo's Transactional › Logs show each email's delivery.
- `MAIL_PROVIDER=firebase-trigger-email` with `MAIL_FIRESTORE_COLLECTION` (default `milagros_mail`): one Firestore
  document `{to, message: {subject, text, html}}` per email, which the Firebase **Trigger Email from Firestore**
  extension sends through its SMTP account and marks with `delivery.state`. The server's Firebase Admin identity needs
  Firestore write access. `log` (local and tests only) sends nothing and returns the code as `dev_code`.

## Brevo setup

1. A Brevo account; the free plan sends 300 emails a day.
2. **Senders, Domains & Dedicated IPs › Senders:** add and verify the sender address.
3. **SMTP & API › API keys:** generate a key and put it only in the host's settings as `BREVO_API_KEY`.

## Firebase setup (project `milagros-mdrrmo`)

1. **Phone:** Authentication › Sign-in method › Phone is on, SMS region policy allows only the Philippines, and the
   Android apps need the SHA-1 and SHA-256 of every signing key (docs/verified-mobile.md, step 4).
2. **Email** (only with `MAIL_PROVIDER=firebase-trigger-email`): Extensions › **Trigger Email from Firestore**, with the SMTP URI and password of the sending account
   (`milagros.masbate.noreply@gmail.com`, a Gmail app password stored by Firebase as a secret), collection
   `milagros_mail`, default FROM `Milagros, Masbate <milagros.masbate.noreply@gmail.com>`.
