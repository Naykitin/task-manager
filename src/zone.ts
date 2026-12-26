/**
 * Where this browser's days begin, for the server's reports. The time zone knows the clock
 * changes; today's offset is for a server or browser that does not know the zone.
 */
export function localZone(): { tz: string; tzOffset: number } {
  return { tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "", tzOffset: -new Date().getTimezoneOffset() };
}
