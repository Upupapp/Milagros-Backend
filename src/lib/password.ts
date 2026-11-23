import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, options: ScryptOptions) => Promise<Buffer>;

/** scrypt's own default cost (N = 2^14): what a hash without a cost tag was made with. */
const DEFAULT_COST = 16_384;
/** The costs a stored hash may name: powers of two from 2^10 to the default. */
const validCost = (n: number) => Number.isInteger(n) && n >= 1024 && n <= DEFAULT_COST && (n & (n - 1)) === 0;

/**
 * `scrypt$<salt b64>$<hash b64>`, or `scrypt:<N>$<salt b64>$<hash b64>` when made at a cost other than the default.
 * Mock identities only; the real provider owns passwords later.
 */
export async function hashPassword(password: string, cost = DEFAULT_COST): Promise<string> {
  if (!validCost(cost)) throw new Error(`scrypt cost must be a power of two from 1024 to ${DEFAULT_COST}`);
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32, { N: cost });
  const alg = cost === DEFAULT_COST ? 'scrypt' : `scrypt:${cost}`;
  return [alg, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, salt, hash] = stored.split('$');
  const tag = /^scrypt(?::(\d+))?$/.exec(alg ?? '');
  const cost = tag?.[1] ? Number(tag[1]) : DEFAULT_COST;
  if (!tag || !validCost(cost) || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: cost });
  return got.length === expected.length && timingSafeEqual(got, expected);
}
