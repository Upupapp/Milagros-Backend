/**
 * The evacuation centers a disaster's teams and its SitReps count: the ones on the Evacuation centers page, which lists
 * managed profiles only. Live test F5.9 (25 Dec 2026): three older rows with no profile made a SitRep say "1 of 6
 * centers with a team" while the page listed three. An older row stays in while it has a team for this disaster, so no
 * officer drops out of a count, and where no center has a managed profile yet the older rows are the list.
 */
export function listedCentres<T extends { id: string; managed_profile?: boolean | undefined }>(
  rows: T[],
  teams: { centre_id: string; members: readonly unknown[] }[],
): T[] {
  if (!rows.some((r) => r.managed_profile)) return rows;
  const withTeam = new Set(teams.filter((t) => t.members.length).map((t) => t.centre_id));
  return rows.filter((r) => r.managed_profile || withTeam.has(r.id));
}
