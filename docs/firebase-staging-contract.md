# Firebase support staging candidate — not deployed

This candidate preserves the normal backend session envelope with `AUTH_PROVIDER=firebase`. Only pre-provisioned Email/Password identities are supported. Phone/OTP and application identity creation return NOT_SUPPORTED. BE-23: the one exception is `POST /citizen/profile/mobile/verified`, which checks the ID token of a Firebase phone sign-in made on the device to save a resident's verified mobile number (sign-in itself stays Email/Password; docs/verified-mobile.md). Firebase public app configuration and Admin runtime credentials are separate. No passwords, Firebase ID/refresh tokens or raw backend bearer/refresh tokens are persisted by this adapter.

Firestore collection `FIREBASE_USER_MAPPING_COLLECTION` (default `milagros_user_mappings`), document ID = Firebase UID:

```json
{ "firebase_uid": "<exact UID>", "canonical_user_id": "<existing backend users.id>", "enabled": true }
```

No other fields confer authority. A matching non-demo canonical backend user with the same auth_uid is mandatory. Citizen/staff kind and staff profile/grants must be explicitly provisioned; email/name/role-title matching never links an account. This is a minimum explicit identity-to-user mapping, not a claim the entire existing user/profile/domain schema is stored in Firestore. Firestore currently has no verified database in the actual project; this code does not create it or write mappings.

Firebase Admin verifies the configured project's issued ID token and revocation at password sign-in. Each backend access/refresh additionally checks current Firebase disabled/revoked state and enabled mapping. Backend access and refresh tokens are random opaque values stored only as hashes in `firebase_sessions`. Rotation retains session ID, spent-token reuse revokes that session, ordinary logout leaves independent sessions intact, and canonical user token_version remains enforced by existing guards. Provider outage fails closed; no mock or cached-identity fallback.

Configuration: `AUTH_PROVIDER=firebase`, `FIREBASE_PROJECT_ID=milagros-mdrrmo`, actual verified public `FIREBASE_WEB_API_KEY`, exact CORS origins, explicit DATA_ADAPTER/DATA_DIR/UPLOADS_DIR, no demo seed. Supply Google runtime identity by a least-privilege secure credential reference; do not put its contents into build arguments, environment evidence or source. Mapping reads require Firestore access and identity/revocation checks require appropriate Firebase Auth access. Account or mapping provisioning permissions belong to a separate finite setup actor, not the serving API. Do not grant broad Owner solely to make tests pass.

Production is deliberately rejected for this candidate. File/memory domain/session storage remains staging-only: file restart tests do not establish crash-atomic multi-collection durability, backup recovery or real-data suitability. First remote exercise, if separately authorized, must contain synthetic records only on an owned persistent volume. No real resident migration or automatic creation of users, staff grants, databases, rules, domains or service accounts.

Local emulator command (owned free loopback ports; no cloud project):

```
MILAGROS_FIREBASE_EMULATOR_TEST=true firebase emulators:exec --only auth,firestore --project demo-milagros-support --config test/emulator/firebase-local.json "node --import tsx --test test/emulator/firebase-gateway.test.ts"
```

Gateway startup rejects partial/non-loopback emulator configuration and non-demo project IDs in emulator mode. Auth and Firestore emulator hosts must both be explicitly set by the emulator runner. Emulator tests exercise Admin SDK and metadata/mapping rejection, not production signing-key verification or cloud IAM/rules qualification. SDK production verification remains required against the exact intended project before any hosted readiness claim.

`Dockerfile.staging` is an unbuilt local packaging proposal. It starts no service by itself and must not be run against another application's volumes or network. Review/pin the image and build a local OCI artifact before any separately authorized target setup. Bind target port to host loopback only, retain the existing proxy and other LGU services, mount only owned staging data/uploads and read-only credential reference, and use a reviewed memory/CPU limit after capacity approval. HTTPS hostname/proxy routing requires explicit ownership and separate authorization. No hosted health, native, SMS, payments, production or release acceptance is implied.
