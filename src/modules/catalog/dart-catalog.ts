/**
 * A tiny parser for the Dart const subset the mobile app's lib/services/mock_catalog.dart uses (constructor calls with
 * named args, lists, maps and sets, adjacent string literals, static const references, enum values). Used by
 * scripts/import-mobile-catalog.ts to regenerate src/seed/mobile-catalog.json, and by the parity test.
 */
/** Arguments that only say how the app draws a form; its JSON (the server's ServiceFormSpec) does not have them. */
const APP_ONLY_ARGS: ReadonlySet<string> = new Set(['reviewOnlyWhenKnown']);

type Tok = { t: 'str' | 'num' | 'id' | 'p'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (src.startsWith('//', i)) {
      i = src.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (src.startsWith('/*', i)) {
      i = src.indexOf('*/', i) + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let s = '';
      i++;
      while (src[i] !== c) {
        if (src[i] === '\\') {
          const n = src[i + 1]!;
          s += n === 'n' ? '\n' : n;
          i += 2;
          continue;
        }
        s += src[i];
        i++;
      }
      i++;
      const last = out[out.length - 1];
      if (last?.t === 'str')
        last.v += s; // adjacent literals concatenate
      else out.push({ t: 'str', v: s });
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9.]+/.exec(src.slice(i))![0];
      out.push({ t: 'num', v: m });
      i += m.length;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$.]*/.exec(src.slice(i))![0];
      out.push({ t: 'id', v: m });
      i += m.length;
      continue;
    }
    out.push({ t: 'p', v: c });
    i++;
  }
  return out;
}

class Parser {
  i = 0;
  consts: Record<string, unknown> = {};
  constructor(private readonly toks: Tok[]) {}
  peek(o = 0) {
    return this.toks[this.i + o];
  }
  next() {
    return this.toks[this.i++]!;
  }
  expect(v: string) {
    const t = this.next();
    if (t.v !== v) throw new Error(`expected ${v} got ${t.v} at token ${this.i}`);
  }
  skipGeneric() {
    if (this.peek()?.v !== '<') return;
    let depth = 0;
    do {
      const t = this.next();
      if (t.v === '<') depth++;
      if (t.v === '>') depth--;
    } while (depth > 0);
  }
  value(): unknown {
    if (this.peek()?.v === 'const') this.next();
    this.skipGeneric();
    const t = this.next();
    if (t.t === 'str') return t.v;
    if (t.t === 'num') return Number(t.v);
    if (t.v === '[') {
      const arr: unknown[] = [];
      while (this.peek()!.v !== ']') {
        arr.push(this.value());
        if (this.peek()!.v === ',') this.next();
      }
      this.next();
      return arr;
    }
    if (t.v === '{') {
      const obj: Record<string, unknown> = {};
      const set: unknown[] = [];
      while (this.peek()!.v !== '}') {
        const k = this.value();
        if (this.peek()!.v === ':') {
          this.next();
          obj[String(k)] = this.value();
        } else set.push(k); // a Set literal, e.g. <String>{'Residential'}
        if (this.peek()!.v === ',') this.next();
      }
      this.next();
      return set.length ? set : obj;
    }
    if (t.t === 'id') {
      if (t.v === 'true') return true;
      if (t.v === 'false') return false;
      if (t.v === 'null') return null;
      if (this.peek()?.v === '(') {
        this.next();
        const args: Record<string, unknown> = { $type: t.v };
        let pos = 0;
        while (this.peek()!.v !== ')') {
          if (this.peek()!.t === 'id' && this.peek(1)?.v === ':') {
            const k = this.next().v;
            this.next();
            const v = this.value();
            if (!APP_ONLY_ARGS.has(k)) args[k] = v;
          } else args[`$${pos++}`] = this.value();
          if (this.peek()!.v === ',') this.next();
        }
        this.next();
        return args;
      }
      if (t.v in this.consts) return this.consts[t.v];
      const dot = t.v.lastIndexOf('.');
      if (dot > 0) return t.v.slice(dot + 1); // enum value, e.g. ServiceFieldType.date → 'date'
      throw new Error(`unknown identifier ${t.v}`);
    }
    throw new Error(`unexpected ${t.v} at token ${this.i}`);
  }
  /** Reads every `static const NAME = value;` in order. */
  statics(): void {
    while (this.i < this.toks.length) {
      if (this.peek()!.v === 'static' && (this.peek(1)?.v === 'const' || this.peek(1)?.v === 'final')) {
        const name = this.peek(2)!.v;
        if (this.peek(3)?.v !== '=') {
          this.i++;
          continue;
        }
        this.i += 4;
        this.consts[name] = this.value();
        continue;
      }
      this.i++;
    }
  }
}

const strip = (o: Record<string, unknown>) => {
  const { $type: _t, ...rest } = o;
  return rest;
};
function toJson(item: Record<string, unknown>) {
  const out: Record<string, unknown> = strip(item);
  const spec = item['formSpec'] as Record<string, unknown> | undefined;
  if (spec) {
    out['formSpec'] = {
      steps: (spec['steps'] as Record<string, unknown>[]).map((s) => ({
        ...strip(s),
        fields: (s['fields'] as Record<string, unknown>[]).map((f) => ({ required: true, ...strip(f) })),
      })),
    };
  }
  return out;
}

/** The documentTypes and assistanceTypes lists of mock_catalog.dart as CatalogItem JSON (ServiceFormField.required defaults to true). */
export function parseMobileCatalog(src: string): { documentTypes: Record<string, unknown>[]; assistanceTypes: Record<string, unknown>[] } {
  // Only the catalogue part: from the purpose options to the end of assistanceTypes.
  const from = src.indexOf('static const _barangayPurposeOptions');
  const to = src.indexOf('static const evacuationCenters');
  const p = new Parser(tokenize(src.slice(from, to)));
  p.statics();
  const docs = p.consts['documentTypes'] as Record<string, unknown>[];
  const aid = p.consts['assistanceTypes'] as Record<string, unknown>[];
  return { documentTypes: docs.map(toJson), assistanceTypes: aid.map(toJson) };
}
