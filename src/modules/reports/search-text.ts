/**
 * Ported verbatim from the Admin Portal (src/app/core/search.ts) so server search ranks exactly like the portal.
 * Text matching for the portal's search. Pure functions, so they can be tested without the app.
 * A query matches an entry when EVERY word of the query matches somewhere in it.
 */
export type ResultType = 'page' | 'record' | 'person' | 'barangay' | 'service' | 'action';

export interface Entry {
  type: ResultType;
  title: string;
  subtitle: string;
  /** Everything else that should be findable: other cells, descriptions, statuses. */
  text: string;
  icon: string;
  link: string[];
  params?: Record<string, string>;
  /** For a barangay: choosing it filters the whole portal to it. */
  scope?: string;
}

interface Hit extends Entry {
  score: number;
}

/** Lower case, no accents (ñ → n), and anything that is not a letter or digit becomes a space. */
export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function tokens(q: string): string[] {
  return normalize(q).split(' ').filter(Boolean);
}

/** Words people use for the same thing, in English and Filipino. Each group is searched together. */
const GROUPS: string[][] = [
  ['dokyu', 'document', 'documents', 'docs', 'dokumento', 'papeles', 'certificate', 'certificates'],
  ['tulong', 'assistance', 'aid', 'ayuda', 'help', 'aics'],
  ['sakuna', 'emergency', 'disaster', 'calamity', 'kalamidad', 'incident', 'incidents'],
  ['balita', 'news', 'post', 'posts', 'announcement', 'announcements', 'anunsiyo', 'abiso'],
  ['resident', 'residents', 'citizen', 'citizens', 'residente', 'mamamayan'],
  ['barangay', 'brgy', 'bgy', 'barangays'],
  ['id', 'ids', 'identification'],
  ['admin', 'admins', 'staff', 'user', 'users', 'kawani'],
  ['permission', 'permissions', 'access', 'role', 'roles', 'rights'],
  ['payment', 'payments', 'pay', 'bayad', 'transaction', 'transactions'],
  ['fee', 'fees', 'singil', 'price', 'cost'],
  ['verify', 'verification', 'verified', 'beripikasyon'],
  ['event', 'events', 'kaganapan', 'okasyon'],
  ['evacuation', 'evac', 'likas', 'paglikas', 'shelter'],
  ['hotline', 'hotlines', 'phone', 'telepono', 'number'],
  ['banner', 'banners', 'carousel', 'poster', 'posters'],
  ['notification', 'notifications', 'alert', 'alerts', 'broadcast', 'broadcasts', 'paalala'],
  ['report', 'reports', 'export', 'exports', 'csv', 'download'],
  ['mayor', 'punong', 'alkalde'],
  ['pending', 'waiting', 'naghihintay'],
  ['office', 'offices', 'opisina', 'tanggapan'],
  ['senior', 'seniors', 'elderly', 'matanda'],
  ['burial', 'funeral', 'libing'],
  ['medical', 'hospital', 'medicine', 'gamot'],
  ['clearance', 'clearances'],
  ['duplicate', 'duplicates', 'doble'],
];
const SYNONYMS = new Map<string, string[]>();
for (const g of GROUPS) for (const w of g) SYNONYMS.set(w, g);

/** The word itself plus the words that mean the same. */
export function alternatives(token: string): string[] {
  return SYNONYMS.get(token) ?? [token];
}

/** Edit distance with a cut-off: returns a number above `max` as soon as it is certain. */
export function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let before: number[] = [];
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      // Two letters swapped ("clearnace") counts as one slip.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2]! + 1);
      cur.push(v);
      best = Math.min(best, v);
    }
    if (best > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length]!;
}

/** How many slips to forgive: none for short words, one for 4–7 letters, two beyond. */
const slips = (word: string) => (word.length < 4 || /^\d+$/.test(word) ? 0 : word.length < 8 ? 1 : 2);

/**
 * How well one query word matches a piece of normalized text.
 * 4 whole word · 3 start of a word · 2 inside a word · 1 a near-miss spelling · 0 no match.
 */
export function wordScore(token: string, words: string[]): number {
  let best = 0;
  for (const alt of alternatives(token)) {
    const own = alt === token;
    for (const w of words) {
      if (w === alt) return own ? 4 : 3.5;
      if (w.startsWith(alt)) best = Math.max(best, own ? 3 : 2.5);
      else if (alt.length >= 3 && w.includes(alt)) best = Math.max(best, 2);
      else if (own && best < 1 && slips(alt) && distance(alt, w.slice(0, alt.length + 1), slips(alt)) <= slips(alt)) best = 1;
    }
  }
  return best;
}

interface Indexed {
  entry: Entry;
  title: string[];
  rest: string[];
}

export function index(entries: Entry[]): Indexed[] {
  return entries.map((entry) => ({
    entry,
    title: normalize(entry.title).split(' '),
    rest: normalize(entry.subtitle + ' ' + entry.text).split(' '),
  }));
}

const TYPE_BOOST: Record<ResultType, number> = { page: 1.5, action: 1.2, service: 1.1, person: 1.1, barangay: 1, record: 1 };

/** Ranked matches. Title matches count three times as much as matches elsewhere. */
export function search(indexed: Indexed[], query: string): Hit[] {
  const qs = tokens(query);
  if (!qs.length) return [];
  const hits: Hit[] = [];
  for (const it of indexed) {
    let total = 0;
    let all = true;
    for (const t of qs) {
      const s = Math.max(wordScore(t, it.title) * 3, wordScore(t, it.rest));
      if (!s) {
        all = false;
        break;
      }
      total += s;
    }
    if (!all) continue;
    // The whole query appearing in the title, in order, is the strongest signal.
    const phrase = it.title.join(' ').includes(qs.join(' ')) ? 6 : 0;
    // A record that can be opened and worked on outranks a row in a list.
    const actionable = it.entry.params?.['open'] ? 1.3 : 1;
    hits.push({ ...it.entry, score: (total / qs.length + phrase) * TYPE_BOOST[it.entry.type] * actionable });
  }
  return hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}

/** Words from the index that are close to a query word that found nothing: "did you mean". */
export function didYouMean(indexed: Indexed[], query: string): string {
  const vocab = new Set<string>();
  for (const it of indexed) for (const w of it.title) if (w.length >= 4) vocab.add(w);
  const fixed = tokens(query).map((t) => {
    if (wordScore(t, Array.from(vocab)) >= 2) return t;
    let best = t;
    let bestD = 3;
    for (const w of vocab) {
      const d = distance(t, w, 2);
      if (d < bestD) {
        bestD = d;
        best = w;
      }
    }
    return best;
  });
  const out = fixed.join(' ');
  return out === tokens(query).join(' ') ? '' : out;
}

/** Splits text into pieces, marking the parts that match a query word, for highlighting. */
export function highlight(text: string, query: string): { text: string; hit: boolean }[] {
  const words = tokens(query)
    .flatMap(alternatives)
    .filter((w) => w.length >= 2)
    .sort((a, b) => b.length - a.length);
  if (!words.length) return [{ text, hit: false }];
  const re = new RegExp('(' + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'ig');
  return text
    .split(re)
    .filter((p) => p !== '')
    .map((p) => ({ text: p, hit: words.includes(p.toLowerCase()) }));
}
