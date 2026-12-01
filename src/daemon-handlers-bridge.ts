// Delivering a message into a live session: through its session bridge
// (the toriel-session-bridge extension, reached as the `/toriel-inject` command over
// the child's own RPC pipe) when it has one, else through pi's steering queue.
// See docs/design.md, "Session bridge". Only messages from other sessions come
// here; the user's own prompts stay ordinary user messages.
import { INJECT_COMMAND, type InjectKind, mergedQueueTexts } from "./daemon-bridge.ts";
import type { DaemonContext } from "./daemon-context.ts";
import { heldQueueTexts } from "./daemon-session.ts";
import type { DaemonSession } from "./daemon-session.ts";
import { log } from "./log.ts";
import { errText } from "./util.ts";

/** Tell controllers what the strip should show: compaction-held messages (a command's prompt shows its command), then the bridge's pending. */
export function announceBridgeQueue(ctx: DaemonContext, s: DaemonSession): void {
  ctx.hub.announceQueue(s.id, mergedQueueTexts(heldQueueTexts(s.held ?? []), ctx.bridges.texts(s.id)));
}

/**
 * Deliver `body` into a live session; returns which path carried it. The caller guarantees a live child. `kind` makes it a message
 * of another custom type with structured `details` (a `!command` result); a session without the bridge gets `body` steered as text.
 */
export async function deliverToSession(ctx: DaemonContext, s: DaemonSession, body: string, kind?: InjectKind): Promise<"bridge" | "legacy"> {
  const child = s.child;
  if (!child) {
    throw new Error("the session has no live child to receive the message");
  }
  if (s.sessionBridge === undefined) {
    await ctx.children.detectBridge(s);
  }
  // a ride-along message never starts a run (the bridge drops one in an idle session), so it is not a prompt in flight: the
  // busy-window paths (checks, the idle-goal reminder) may treat the session as free right after it
  if (!kind?.rideAlong) {
    s.promptSentAt = Date.now();
  }
  if (s.sessionBridge) {
    const id = ctx.bridges.newId();
    ctx.bridges.track(s.id, { id, text: body, ...(kind?.label ? { label: kind.label } : {}) });
    announceBridgeQueue(ctx, s);
    try {
      await child.prompt(`/${INJECT_COMMAND} ${JSON.stringify({ id, text: body, ...(kind ? { type: kind.type, data: kind.data } : {}) })}`);
      return "bridge";
    } catch (err) {
      // the command never reached the extension: nothing is pending there, so steer instead
      ctx.bridges.fail(s.id, id);
      announceBridgeQueue(ctx, s);
      if (kind?.rideAlong) {
        throw err;
      }
      log(`session ${s.id}: bridge inject ${id} was refused (${errText(err)}); using steering`);
    }
  } else if (kind?.rideAlong) {
    throw new Error("the session has no bridge, and a message that only rides along a run is never steered");
  } else if (ctx.bridges.shouldWarnLegacy(s.id)) {
    log(`session ${s.id}: no session bridge; using legacy steering. Restart the session.`);
  }
  await child.prompt(body, undefined, "steer");
  return "legacy";
}
