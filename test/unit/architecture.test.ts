/**
 * Module boundaries (v1 review sweep). Route and service code talks to infrastructure only through ports, and
 * modules use each other's services and schemas, never each other's route files. The composition roots
 * (container.ts, app.ts, wiring/) are the only places that know the concrete adapters and every module.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { describe, it } from 'node:test';

const SRC = resolve('src');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
const imports = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^'"]*?from '(\.[^']+)'/gm)].map((m) =>
    relative(SRC, resolve(dirname(file), m[1]!)),
  );
const all = files(SRC).map((f) => ({ file: relative(SRC, f), deps: imports(f) }));

describe('architecture: module boundaries', () => {
  it('modules, plugins, lib and ports never import a concrete adapter', () => {
    const bad = all
      .filter((f) => /^(modules|plugins|lib|ports)\//.test(f.file))
      .flatMap((f) => f.deps.filter((d) => d.startsWith('adapters/')).map((d) => `${f.file} → ${d}`));
    assert.deepEqual(bad, []);
  });
  it("a module never imports another module's routes", () => {
    const bad = all
      .filter((f) => f.file.startsWith('modules/'))
      .flatMap((f) =>
        f.deps
          .filter((d) => {
            const [, mod] = f.file.split('/');
            const [top, other, ...rest] = d.split('/');
            return top === 'modules' && other !== mod && /routes\.ts$/.test(rest.join('/'));
          })
          .map((d) => `${f.file} → ${d}`),
      );
    assert.deepEqual(bad, []);
  });
  it('lib and ports never import modules; plugins only the identity/reference basics the auth guard needs', () => {
    const allowed = (f: string, d: string) => f === 'plugins/auth.ts' && /^modules\/(identity|reference)\//.test(d);
    const bad = all
      .filter((f) => /^(plugins|lib|ports)\//.test(f.file))
      .flatMap((f) => f.deps.filter((d) => d.startsWith('modules/') && !allowed(f.file, d)).map((d) => `${f.file} → ${d}`));
    assert.deepEqual(bad, []);
  });
  it('adapters depend only on ports, lib and the data definitions', () => {
    const bad = all
      .filter((f) => f.file.startsWith('adapters/'))
      .flatMap((f) => f.deps.filter((d) => /^(modules|plugins|wiring)\//.test(d)).map((d) => `${f.file} → ${d}`));
    assert.deepEqual(bad, []);
  });
  it('no swallowed errors: no empty catch blocks or catch-to-null outside serialisation chain tails', () => {
    const bad = files(SRC)
      .flatMap((f) =>
        readFileSync(f, 'utf8')
          .split('\n')
          .map((line, n) => ({ line, at: `${relative(SRC, f)}:${n + 1}` })),
      )
      .filter(
        ({ line }) =>
          /\.catch\(\(\) =>|catch (\(\w+\) )?\{\s*\}/.test(line) && !/(chain|tail) = run\.catch\(\(\) => undefined\)/.test(line),
      )
      .map((x) => x.at);
    assert.deepEqual(bad, []);
  });
});
