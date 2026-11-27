const kst = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** 'YYYY-MM-DD' of the given instant in Asia/Seoul. */
export function toKstDay(d: Date): string {
  return kst.format(d);
}
