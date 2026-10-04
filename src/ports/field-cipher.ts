/** Field encryption (Sprint 20): wallet ID numbers at rest. Local AES-256-GCM key now; a KMS-held key later. */
export interface FieldCipher {
  encrypt(plain: string): string;
  /** Throws when the ciphertext was tampered with or made with another key. */
  decrypt(sealed: string): string;
}
