/**
 * Work kept in one person's name. When somebody can do less than before (access taken away, another role, the account
 * turned off or deleted), what they had started goes back to their colleagues in the same save. The module that keeps such
 * work says how (requests/staff.ts), so access control needs to know nothing about it.
 */
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from './engine.ts';

/** `person`: what they can do from now on; null when their account is turned off or deleted. */
type HandBack = (tx: RepositoryFactory, req: FastifyRequest, userId: string, person: Person | null) => Promise<void>;
const handBacks: HandBack[] = [];
export function addHandBack(h: HandBack) {
  handBacks.push(h);
}

export async function handBackWork(tx: RepositoryFactory, req: FastifyRequest, userId: string, person: Person | null): Promise<void> {
  for (const h of handBacks) await h(tx, req, userId, person);
}
