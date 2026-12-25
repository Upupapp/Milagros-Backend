/** A mobile number as staff may see it when the number itself is not theirs to read: "09XX XXX 9002"; '' without one. */
export const maskMobile = (m: string | null) => (m && m.length >= 4 ? `09XX XXX ${m.slice(-4)}` : '');
