/**
 * A disaster's natural key: its name (case and spacing folded) and its start date. Shared by the disaster routes and the
 * historical imports (BE-27: in its own file, so the imports module does not import another module's routes).
 */
export const disasterKey = (name: string, startedOn: string) => `${name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')}:${startedOn}`;
