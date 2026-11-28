// /tip and the startup tip (ticket 300), the controller's half: ask the daemon for the next tip and show it on the
// status line long enough to read. The daemon picks it (daemon-tips.ts), so two controllers never repeat each other.
import type { Host } from "./host.ts";

/** How long a tip stays on the status line. */
export const TIP_MS = 15_000;

/**
 * Show the next tip. `startup`: the tip shown when toriel opens, which says nothing when there is none (tips off) or
 * the daemon did not answer; /tip says so instead. Only asks the daemon: a sleeping session is not woken.
 */
export async function showTip(h: Pick<Host, "request" | "notify">, startup = false): Promise<void> {
  let text: string | undefined;
  try {
    const data = (await h.request({ type: "tip", ...(startup ? { startup: true } : {}) }, 5000)) as { text?: string } | undefined;
    text = data?.text;
  } catch (err) {
    if (!startup) {
      throw err;
    }
    return;
  }
  if (text) {
    h.notify(`tip: ${text}`, TIP_MS);
  } else if (!startup) {
    h.notify("no tip to show");
  }
}
