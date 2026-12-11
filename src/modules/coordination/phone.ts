import { AppError } from '../../lib/errors.ts';
/** Syntactic dialing policy only. Never proves assignment, reachability or human verification. */
export function canonicalPhone(input: string | null): string | null {
  if (input === null) return null;
  if (!/^[+0-9() -]+$/.test(input))
    throw new AppError(422, 'DIRECTORY_PHONE_UNSAFE', 'Use an international +digits or short-code channel without URI/control characters');
  const value = input.replace(/[() -]/g, '');
  if (!/^(\+[1-9]\d{6,14}|\d{3,6})$/.test(value))
    throw new AppError(422, 'DIRECTORY_PHONE_UNSAFE', 'Unsupported dialing syntax; no automatic country or extension conversion');
  return value;
}
export function safeWebsite(input: string | null): string | null {
  if (input === null) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    throw new AppError(422, 'DIRECTORY_WEBSITE_UNSAFE', 'Use an explicit HTTPS address');
  }
  const host = url.hostname.replace(/\.$/, '');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    !host.includes('.') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.startsWith('[') ||
    /[\r\n]/.test(input)
  )
    throw new AppError(
      422,
      'DIRECTORY_WEBSITE_UNSAFE',
      'Only credential-free HTTPS named external-host handoff is supported; no IP/local-host channels',
    );
  return url.href;
}
