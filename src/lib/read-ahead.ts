import type { FastifyRequest } from 'fastify';
import {
  ReadOnlyUnitError,
  type CollectionSpec,
  type DataStore,
  type FindQuery,
  type Repository,
  type RepositoryFactory,
  type Row,
} from '../ports/repository.ts';

/**
 * Reads ahead, for a figure over thousands of records made with a service that reads one (a stock batch's balance, say).
 * That service makes a few single-row reads each time, so one call per record was thousands of queries; through this,
 * inside one unit of work, those reads are answered from rows read in batches, and any other single-row read is made
 * once. Same service, same rules, same answers. For reading only: a write through it is refused.
 */
export class ReadAhead implements RepositoryFactory {
  private readonly answers = new Map<string, Promise<unknown>>();
  constructor(private readonly tx: RepositoryFactory) {}

  /** Rows already read, answered by id from here on. */
  keep<T extends Row>(spec: CollectionSpec<T>, rows: readonly T[]): void {
    for (const row of rows) this.answers.set(this.key(spec, 'id', { id: row.id }), Promise.resolve(row));
  }
  /** These rows by id, in one query. */
  async byId<T extends Row>(spec: CollectionSpec<T>, ids: readonly string[]): Promise<void> {
    if (ids.length) this.keep(spec, await this.tx.repo(spec).find({ in: { id: [...new Set(ids)] } } as unknown as FindQuery<T>));
  }
  /** `findOne({ ...rest, [field]: value })` for every value, in one query. */
  async oneEach<T extends Row>(spec: CollectionSpec<T>, field: keyof T & string, values: readonly string[], rest: Partial<T> = {}) {
    if (!values.length) return;
    const first = new Map<unknown, T>();
    for (const row of await this.tx.repo(spec).find({ where: rest, in: { [field]: values } } as unknown as FindQuery<T>))
      if (!first.has(row[field])) first.set(row[field], row);
    for (const value of values)
      this.answers.set(this.key(spec, 'one', { ...rest, [field]: value }), Promise.resolve(first.get(value) ?? null));
  }

  repo<T extends Row>(spec: CollectionSpec<T>): Repository<T> {
    const repo = this.tx.repo(spec);
    const once = <R>(kind: string, where: object, read: () => Promise<R>): Promise<R> => {
      const key = this.key(spec, kind, where);
      const known = this.answers.get(key) as Promise<R> | undefined;
      if (known) return known;
      const answer = read();
      this.answers.set(key, answer);
      return answer;
    };
    const get = (id: string) => once('id', { id }, () => repo.get(id));
    const refuse = () => Promise.reject(new ReadOnlyUnitError(`a write to ${spec.name}`));
    return Object.assign(Object.create(repo) as Repository<T>, {
      get,
      require: async (id: string) => (await get(id)) ?? repo.require(id),
      findOne: (where: Partial<T>) => once('one', where, () => repo.findOne(where)),
      all: (where: Partial<T> = {}) => once('all', where, () => repo.all(where)),
      insert: refuse,
      insertMany: refuse,
      update: refuse,
      delete: refuse,
    });
  }

  /** `req` for the services called with this: the ones that read through `req.server.deps.store` read through it too. */
  request(req: FastifyRequest): FastifyRequest {
    const store = Object.assign(Object.create(req.server.deps.store) as DataStore, {
      repo: <T extends Row>(spec: CollectionSpec<T>) => this.repo(spec),
    });
    const deps = { ...req.server.deps, store };
    const server = new Proxy(req.server, { get: (target, key, receiver) => (key === 'deps' ? deps : Reflect.get(target, key, receiver)) });
    return new Proxy(req, { get: (target, key, receiver) => (key === 'server' ? server : Reflect.get(target, key, receiver)) });
  }

  private key(spec: { name: string }, kind: string, where: object): string {
    const fields = Object.entries(where).filter(([, v]) => v !== undefined);
    return `${spec.name}|${kind}|${JSON.stringify(fields.sort(([a], [b]) => (a < b ? -1 : 1)))}`;
  }
}
