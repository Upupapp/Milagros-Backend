/**
 * Resident ID QR signer (Sprint 19): compact JWS. The local adapter holds an Ed25519 dev key; production swaps in a key held
 * by the LGU (KMS/HSM) behind the same port. Verifiers may check offline with the published public key (GET /id-keys).
 */
export interface IdQrPayload {
  /** Payload version. */
  v: 1;
  /** Resident ID number (= resident no). */
  n: string;
  /** Card generation: a reissue bumps it, so an older card's QR reads "Replaced". */
  g: number;
  /** Valid until (YYYY-MM-DD, Manila). */
  exp: string;
  /** Issued at (unix seconds). */
  iat: number;
}

export interface IdSigner {
  readonly kid: string;
  sign(payload: IdQrPayload): string;
  /** Returns the payload when the signature verifies; throws QrInvalidError otherwise. */
  verify(token: string): IdQrPayload;
  publicJwk(): Record<string, string>;
}

export class QrInvalidError extends Error {}
