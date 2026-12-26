/** The portal's own words for "How checked"; the ticked ones are saved together as one text, joined by "; ". */
const PHONE = 'Phone or radio call';
const ON_SITE = ['House-to-house visit', 'Site visit'];

/**
 * A report given by phone or radio that nobody has seen on site yet (S14, decided 26 Dec 2026). On a disaster day a barangay without
 * a signal or a road calls it in, so it can be sent and approved without a photo; the portal marks it "Not seen on site yet".
 * With a visit ticked too, it was seen, and it needs its photo or file as before.
 */
export function notSeenYet(data: { method: string }): boolean {
  const ways = data.method.split(';').map((w) => w.trim());
  return ways.includes(PHONE) && !ways.some((w) => ON_SITE.includes(w));
}
