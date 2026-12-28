import type { Deps } from '../../container.ts';
import { AppError } from '../../lib/errors.ts';

/**
 * Has the malware scanner look at an upload before it is stored or read. Only a file it found clean goes on (or, with no
 * scanner set up, `skipped`). A scanner that gives no answer is a 503 (plugins/errors.ts): nothing is stored unscanned.
 */
export async function scanUpload(deps: Pick<Deps, 'scanner'>, bytes: Buffer, ext: string): Promise<'clean' | 'skipped'> {
  const verdict = await deps.scanner.scan(bytes, ext);
  if (verdict === 'infected')
    throw new AppError(422, 'FILE_INFECTED', 'The safety check found a problem in this file, so it was not saved. Choose another file.');
  if (verdict === 'unchecked')
    throw new AppError(
      422,
      'FILE_NOT_CHECKED',
      'This file could not be checked for viruses, so it was not saved. Remove its password, or save it again and try once more.',
    );
  return verdict;
}
