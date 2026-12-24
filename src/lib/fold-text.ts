/** Text as searches compare it: lower case, without accents or repeated spaces ("nino" finds "Niño", "pena" "PEÑA"). */
export const foldText = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
