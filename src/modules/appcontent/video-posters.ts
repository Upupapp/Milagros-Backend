/**
 * Pictures of published videos, made from the video when first asked for and kept in memory (Kim, 28 Dec 2026). A video never
 * changes under its id, so nothing is stored and videos posted before this have one too. Requests for the same picture share
 * one try. A video no picture can be made of is remembered; a missing or busy tool (an error) is tried again next time.
 */
export class VideoPosters {
  private kept = new Map<string, Buffer | null>();
  private making = new Map<string, Promise<Buffer | null>>();
  constructor(private most = 60) {}

  async get(id: string, make: () => Promise<Buffer | null>): Promise<Buffer | null> {
    const had = this.kept.get(id);
    if (had !== undefined) {
      // The least recently shown goes first.
      this.kept.delete(id);
      this.kept.set(id, had);
      return had;
    }
    let work = this.making.get(id);
    if (!work) {
      work = make()
        .then((poster) => {
          this.kept.set(id, poster);
          if (this.kept.size > this.most) this.kept.delete(this.kept.keys().next().value!);
          return poster;
        })
        .finally(() => this.making.delete(id));
      this.making.set(id, work);
    }
    return work;
  }
}
