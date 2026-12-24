/**
 * The self-hosted server's record: one JSON line per event, for the
 * operator's own log system. It never holds content, a token, a cookie or the
 * access code.
 */

/** Limited events written per source and minute; the rest are counted. */
export const LIMITED_PER_MINUTE = 30;
const MINUTE_MS = 60_000;

export type Log = {
  write(event: string, fields?: Record<string, unknown>): void;
  /** The same, for what was refused and what needs no session: it can be a
   * flood, so `source` (a session, or a kind of event) gets only so many. */
  limited(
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
  const write: Log["write"] = (event, fields = {}) => {
    const time = new Date(now()).toISOString();
    try {
      line(JSON.stringify({ time, event, ...fields }));
    } catch {
      // Nowhere to say so; the server goes on, and stops when it is told to.
    }
  };
  /** Forget `source` if its minute is over, or in any case. */
  const end = (source: string, anyway = false) => {
    const { since, count } = sources.get(source) ?? { since: 0, count: 0 };
    if (!anyway && now() - since < MINUTE_MS) return;
    sources.delete(source);
    if (count > LIMITED_PER_MINUTE) {
      write("not recorded", { source, count: count - LIMITED_PER_MINUTE });
    }
  };
  return {
    write,
    limited(source, event, fields) {
      end(source);
      const minute = sources.get(source) ?? { since: now(), count: 0 };
      sources.set(source, minute);
      if (++minute.count <= LIMITED_PER_MINUTE) write(event, fields);
    },
    flush(all) {
      for (const source of [...sources.keys()]) end(source, all);
    },
  };
}
