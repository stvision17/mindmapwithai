/** Contact-address shape (also checked before every mail is sent). No quotes, brackets, commas or whitespace. */
export const CONTACT_EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
export const CONTACT_EMAIL_MAX = 254;

export const isValidContactEmail = (v: unknown): v is string =>
  typeof v === "string" && v.length <= CONTACT_EMAIL_MAX && CONTACT_EMAIL_RE.test(v);
