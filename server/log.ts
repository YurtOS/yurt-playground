/**
 * The self-hosted server's record: one JSON line per event, for the
 * operator's own log system. It never holds content, a token, a cookie or the
 * access code.
 */

/** Refused events written per source and minute; the rest are counted. */
export const REFUSED_PER_MINUTE = 30;
const MINUTE_MS = 60_000;

export type Log = {
  write(event: string, fields?: Record<string, unknown>): void;
  /** The same, for what was refused: whoever sends it can send a great deal,
   * so `source` (a session, or everyone without one) gets only so many. */
  refused(
    source: string,
    event: string,
    fields?: Record<string, unknown>,
  ): void;
  /** Write the counts of the minutes that are over, or of all. */
  flush(all?: boolean): void;
};

export function createLog(
  line: (text: string) => void = console.log,
  now: () => number = Date.now,
): Log {
  const sources = new Map<string, { since: number; count: number }>();
  const write: Log["write"] = (event, fields = {}) =>
    line(JSON.stringify({
      time: new Date(now()).toISOString(),
      event,
      ...fields,
    }));
  const flush = (all = false) => {
    for (const [source, { since, count }] of sources) {
      if (!all && now() - since < MINUTE_MS) continue;
      sources.delete(source);
      if (count > REFUSED_PER_MINUTE) {
        write("more refused", { source, count: count - REFUSED_PER_MINUTE });
      }
    }
  };
  return {
    write,
    refused(source, event, fields) {
      flush();
      const minute = sources.get(source) ?? { since: now(), count: 0 };
      sources.set(source, minute);
      if (++minute.count <= REFUSED_PER_MINUTE) write(event, fields);
    },
    flush,
  };
}
