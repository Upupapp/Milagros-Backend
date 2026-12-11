/**
 * Ported from the mobile app (lib/utils/requirement_document_type.dart @ the read-only clone): the document type a
 * requirement label asks for, so the same document can be reused on another service.
 */
export function documentTypeFor(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('valid government-issued id')) return 'valid_government_id';
  if (lower.includes('cedula')) return 'cedula';
  if (lower.includes('barangay business clearance')) return 'barangay_business_clearance';
  if (lower.includes('barangay clearance')) return 'barangay_clearance';
  if (lower.includes('barangay certification')) return 'barangay_certification';
  if (lower.includes('dti') && lower.includes('sec')) return 'dti_or_sec_registration';
  if (lower.includes('locational') || lower.includes('zoning')) return 'zoning_clearance';
  if (lower.includes('sanitary permit')) return 'sanitary_permit';
  if (lower.includes('proof of residency') || lower.includes('proof of barangay residency')) return 'proof_of_residency';
  if (lower.includes('solo parent id')) return 'solo_parent_id';
  if (lower.includes('psa birth certificate')) return 'psa_birth_certificate';
  if (lower.includes('2x2')) return 'id_photo_2x2';
  if (lower.includes('birth certificate')) return 'birth_certificate';
  const slug = lower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug === '' ? 'document' : slug;
}

/** Requirements the resident does not upload (an interview, a case study): never offered for upload or reuse. */
export const isNotResidentUploaded = (label: string) =>
  /brief interview|case study|case assessment|details of the record being requested/i.test(label);
