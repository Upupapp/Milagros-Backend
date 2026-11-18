# Verified mobile numbers

Owner decision, 18 Nov 2026 (BE-23 backend, MB-27 app, FE-30 portal).

## What it is for

Advisory SMS (docs/sms.md) texts the mobile number on each resident's profile. Before this change the app kept a
number the resident typed in Edit profile on the phone only, so the server never had it. Now:

- In the app, **Profile › Edit profile › Mobile › Change** (or the "Add your mobile number to get SMS advisories" card
  on the Sakuna tab) opens **Mobile number**. The resident types a PH mobile (09XX or +639XX), Firebase texts a
  6-digit code, the resident enters it (Android can read it by itself), and the server saves the number as
  **Verified**. Changing the number means verifying the new one.
- **One verified number per account.** If another active account already has the number verified, the app says
  "This number is already verified on another account" and nothing is saved. The server never says whose account.
- **Walk-in residents.** Staff with Edit on the Resident registry can enter or change a number on the resident's
  record in the Admin Portal. It shows as **Entered by staff** (not verified). A number the resident typed at
  registration shows as **Unverified**.
- Advisory SMS goes to **everyone with a number**, whatever its source (owner ruling).

## How it works (for the engineers)

Residents sign in to the app through the backend (Email/Password checked against Firebase by the server), so the app
has no Firebase session of its own. To prove a number, the app runs Firebase phone verification on the device
(`FirebaseAuth.verifyPhoneNumber`), signs in to Firebase with that phone credential, sends the Firebase ID token to
`POST /citizen/profile/mobile/verified`, and signs out of Firebase again (deleting the phone-only Firebase user if
the sign-in just created it). The server checks the token with the Admin SDK and reads `phone_number`; the body never
names the number. The code must have been entered in the last 10 minutes.

## What the owner must do in the Firebase console (project `milagros-mdrrmo`)

1. **Authentication › Sign-in method › Add new provider › Phone › Enable.** (Email/Password stays on.)
2. **Blaze plan.** Phone verification sends real SMS and needs the pay-as-you-go plan. Firebase charges **per
   verification SMS sent**, and the price depends on the destination country. Check the current price for the
   **Philippines** on the Firebase pricing page (firebase.google.com/pricing, Identity Platform / phone
   authentication) before you turn it on, and consider a budget alert in Google Cloud Billing.
   Optional: **Authentication › Settings › SMS region policy**, allow only the Philippines, so nobody can make the
   project text numbers abroad.
3. **Test phone numbers for internal testing** (no SMS, no charge): **Authentication › Sign-in method › Phone ›
   Phone numbers for testing**. Add a few made-up numbers with fixed codes, for example `+63 900 000 0001` with code
   `123456`. Use only numbers that are not anyone's real number.
4. **Android app fingerprints.** **Project settings › Your apps › the Android app (`ph.gov.milagrosmasbate.milagros_masbate`) › Add
   fingerprint**: add the **SHA-1 and SHA-256** of every key that signs the app: the upload/release key, the
   **Play App Signing** key (Play Console › Setup › App signing), and the debug key for local builds. Without them,
   Play Integrity fails and Firebase falls back to a reCAPTCHA page in the browser, or refuses the request
   (`app-not-authorized`). Download a fresh `google-services.json` afterwards only if the console asks for it.
5. Nothing changes on the backend server: it already verifies Firebase tokens with its Admin credentials.

## How to test

- **Backend, no Firebase:** `npm test -- be23-verified-mobile` (mock auth: the phone proof is the access token of
  `POST /auth/otp/start` + `POST /auth/sign-in {method: "otp"}`; the advisory SMS test uses a fake Semaphore client).
  By hand on a local server (mock auth): sign in as a demo resident, get a code token for a made-up number with the
  two OTP calls (the mock returns the code as `dev_code`), then
  `POST /api/v1/citizen/profile/mobile/verified {"phone_token": "<that token>"}` with the resident's Bearer.
- **App:** `flutter test test/mb27_mobile_number_test.dart` runs the screen against fake Firebase calls (no SMS).
  The demo build has a simulated flow marked as a sample (code `123456`, nothing is sent).
- **Real phones (staging):** an API build signed with a registered key, against the staging server with
  `AUTH_PROVIDER=firebase`. Use a test phone number from step 3 first, then one real number you own. Check the
  portal's resident record shows the number as Verified. **This has not been done yet**: nothing here has been run
  against real Firebase phone verification or on a device.
