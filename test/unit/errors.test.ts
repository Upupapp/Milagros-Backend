/** Error-handling consistency (v1 review sweep): auth-port failures map to the envelope; other errors are never swallowed. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppError, rethrowAuthError } from '../../src/lib/errors.ts';
import { AuthError } from '../../src/ports/auth.ts';

describe('rethrowAuthError', () => {
  it('maps an AuthError to an AppError with the provider code and the chosen status', () => {
    assert.throws(
      () => rethrowAuthError(new AuthError('TOKEN_EXPIRED', 'Token expired'), 401),
      (e: unknown) => e instanceof AppError && e.statusCode === 401 && e.code === 'TOKEN_EXPIRED',
    );
    assert.throws(
      () => rethrowAuthError(new AuthError('INVALID_CREDENTIALS', 'bad'), 400),
      (e: unknown) => e instanceof AppError && e.statusCode === 400 && e.code === 'INVALID_CREDENTIALS',
    );
  });
  it('rethrows anything else untouched', () => {
    const boom = new Error('db down');
    assert.throws(
      () => rethrowAuthError(boom, 401),
      (e: unknown) => e === boom,
    );
  });
});
