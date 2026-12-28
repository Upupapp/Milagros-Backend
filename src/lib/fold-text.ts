/** Text as searches compare it: lower case, without accents or repeated spaces ("nino" finds "Niño", "pena" "PEÑA"). */
export const foldText = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * A person is found by any of their names, in any order: "Keith Rosero" and "Rosero, Keith" both find "Keith Santiago Rosero Jr".
 * Every word typed has to be there.
 */
export const hasWords = (text: string | null | undefined, typed: string): boolean => {
  const said = foldText(text ?? '');
  return foldText(typed.replace(/[,.]/g, ' '))
    .split(' ')
    .every((word) => said.includes(word));
};
