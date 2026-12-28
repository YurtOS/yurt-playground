/**
 * Joins the text a cell prints while the page still draws what it printed
 * before. JupyterLab lays out the whole of an output for every message added
 * to it, so on a slow machine a cell that prints megabytes, one message for
 * every few hundred lines, left the page no time for anything else for a
 * minute: no click, no Suspend.
 */
import type { JupyterMessage } from "./jupyter_protocol.ts";
import type { JupyterChannel } from "./jupyter_transport.ts";

type Deliver = (message: JupyterMessage, channel: JupyterChannel) => void;

/** The page's share of the time: for each ms of drawing, this many without. */
const REST = 2;
/** At most: a tab that slept while it drew was not busy all that time. */
const MAX_REST_MS = 3_000;
/** JupyterLite hands a message on after a few ms, from a timer. */
const HANDED_ON_MS = 20;
/** A hidden page draws no frames. */
const NO_FRAME_MS = 1_000;

/** Once what was just delivered is on the screen. */
function drawn(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, NO_FRAME_MS);
    setTimeout(
      () => requestAnimationFrame(() => setTimeout(resolve)),
      HANDED_ON_MS,
    );
  });
}

export type StreamPace = {
  /** At once, unless it is text and the page is still busy with earlier text. */
  add: Deliver;
  /** Deliver what waits: something that must come after it follows. */
  flush(): void;
};

export function paceStreams(
  deliver: Deliver,
  onScreen: () => Promise<void> = drawn,
): StreamPace {
  let waiting:
    | { message: JupyterMessage; channel: JupyterChannel; text: string[] }
    | undefined;
  let busy = false;

  const flush = () => {
    if (waiting === undefined) return;
    const { message, channel, text } = waiting;
    waiting = undefined;
    deliver({
      ...message,
      content: { ...message.content, text: text.join("") },
    }, channel);
  };

  const draw = async () => {
    busy = true;
    try {
      while (waiting !== undefined) {
        const from = performance.now();
        flush();
        await onScreen();
        const rest = Math.min(REST * (performance.now() - from), MAX_REST_MS);
        await new Promise((resolve) => setTimeout(resolve, rest));
      }
    } finally {
      busy = false;
    }
  };

  return {
    add(message, channel) {
      if (channel !== "iopub" || message.header.msg_type !== "stream") {
        flush();
        deliver(message, channel);
        return;
      }
      if (
        waiting !== undefined &&
        (waiting.message.content.name !== message.content.name ||
          waiting.message.parent_header.msg_id !==
            message.parent_header.msg_id)
      ) {
        flush();
      }
      waiting ??= { message, channel, text: [] };
      waiting.text.push(String(message.content.text));
      if (!busy) draw();
    },
    flush,
  };
}
