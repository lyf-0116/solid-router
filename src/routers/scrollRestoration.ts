import { onCleanup, onSettled, runWithOwner } from "solid-js";
import { bindEvent, saveCurrentDepth } from "./history.js";
import type { RouterHistory } from "./history.js";

const STORAGE_KEY = "solid-router:scroll";
const AUTO_KEY = "solid-router:scroll-auto";

// A virtual list renders its rows asynchronously, so the document is still
// short when the traversal settles. A single `scrollTo` there is clamped and
// the offset is lost — most often back to the top, occasionally wherever the
// partial layout happened to end. Restoration therefore keeps re-asserting the
// saved offset, one frame at a time, while the document grows.
//
// The re-assertion is bounded, unlike the ResizeObserver tried in #577:
//  - it ends as soon as the saved offset is reachable and actually reached;
//  - a document that genuinely cannot hold the offset (fewer rows now) ends it
//    once the scroll position holds at the clamped bottom for a few frames;
//  - a hard deadline and a frame cap end it regardless, so a list that keeps
//    growing forever cannot pin the viewport to its moving bottom;
//  - the first scroll the restoration did not produce (a gesture, wheel tick or
//    scrollbar drag, including one landing before the settle) cancels it, so a
//    user dragging while the back animation is still running is never yanked
//    back.
const RESTORE_DEADLINE_MS = 3000;
const RESTORE_MAX_FRAMES = 180;
const BOTTOM_SETTLE_FRAMES = 6;
// scroll events closer than this to where we asked the viewport to go are
// treated as echoes of the programmatic scroll, not as the user taking over
const TAKEOVER_TOLERANCE_PX = 8;

interface RestoreJob {
  target: number;
  start: number;
  frames: number;
  settledAtBottom: number;
  frame: number;
  requested: number;
}

const maxScrollY = () =>
  Math.max(
    0,
    document.documentElement.scrollHeight -
      (window.innerHeight || document.documentElement.clientHeight || 0)
  );

const raf = (cb: FrameRequestCallback): number =>
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(cb)
    : (setTimeout(() => cb(performance.now()), 16) as unknown as number);
const cancelRaf = (id: number) =>
  typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(id) : clearTimeout(id);

/**
 * Explicit scroll restoration for back/forward navigation. The browser's
 * native same-document heuristic is unreliable for suspense-driven rendering:
 * if the destination route forces a layout while the document is still short,
 * the saved offset for the previous entry is clamped and lost (#577).
 *
 * Positions are captured continuously from the scroll event, keyed by the
 * `_depth` the router already stamps on every history entry — capturing at
 * scroll time (rather than at exit) stays correct through `useBeforeLeave`
 * blocked/reverted traversals. The map persists to sessionStorage on pagehide
 * so restoration survives reloads, which `scrollRestoration = "manual"`
 * otherwise disables.
 *
 * Restoration starts once the traversal settles and then re-asserts the saved
 * offset frame by frame while the document grows — bounded in time, frames and
 * bottom-dwell, and cancelled the moment the user scrolls. A genuinely shorter
 * list settles at the bottom instead of being dragged after it forever.
 *
 * A server-rendered document load is the exception: the browser restores it
 * natively once the document — streamed boundaries included — has loaded,
 * which a restore at the first client flush cannot match. So an entry is
 * handed back to the browser (`auto`) whenever its document may unload
 * (pagehide), and a hydrating router arriving on a handed-back entry leaves
 * the restore to the browser: it does not scroll, and it takes the entry back
 * (`manual`) only after load or at the first client navigation, whichever
 * comes first. A programmatic scroll during the load cancels the native
 * restore in Firefox and WebKit, and WebKit restores just after the load
 * event, so a `manual` write before then — inside a load listener included —
 * suppresses it; the write waits a task. Handed-back depths are tracked here
 * rather than read from `history.scrollRestoration`, which Firefox reports as
 * the mode before pagehide after a reload. An entry this router pushed and
 * never handed back stays `manual` and gets no native restore, so the router
 * restores it as on a client-rendered load.
 */
export function createScrollRestoration(hydrating?: boolean) {
  const h = window.history;
  // the current entry needs its depth stamp for captures to have a key, even
  // if something replaced history.state after the adapter stamped it
  saveCurrentDepth();
  const depth = (): number | undefined => window.history.state && window.history.state._depth;
  let positions: Record<string, number> = {};
  let handedBack: Record<string, 1> = {};
  try {
    positions = JSON.parse(sessionStorage.getItem(STORAGE_KEY)!) || {};
    handedBack = JSON.parse(sessionStorage.getItem(AUTO_KEY)!) || {};
  } catch {}

  const manual = () => {
    h.scrollRestoration = "manual";
    const d = depth();
    if (d != null) delete handedBack[d];
  };
  const d = depth();
  let deferred = !!hydrating && (h.scrollRestoration === "auto" || (d != null && !!handedBack[d]));
  if (!deferred) manual();
  const claim = () => {
    if (!deferred) return;
    deferred = false;
    manual();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;

  let programmatic = false;
  let pendingDepth: number | undefined;
  let job: RestoreJob | undefined;

  const stopJob = () => {
    if (!job) return;
    cancelRaf(job.frame);
    job = undefined;
  };

  // Gesture events fire before the resulting scroll event, so cancelling here
  // guarantees the next frame cannot re-assert the offset under the user's hand.
  const cancelOnGesture = () => stopJob();

  const step = (now: number) => {
    const current = job;
    if (!current) return;
    current.frames++;
    const reachable = Math.min(current.target, maxScrollY());
    current.requested = reachable;
    if (Math.abs(window.scrollY - reachable) > 0.5) {
      programmatic = true;
      window.scrollTo(0, reachable);
      programmatic = false;
    }
    const atBottom = current.target > maxScrollY() && window.scrollY >= maxScrollY() - 0.5;
    current.settledAtBottom = atBottom ? current.settledAtBottom + 1 : 0;
    const reached = window.scrollY >= current.target - 0.5;
    const timedOut =
      now - current.start >= RESTORE_DEADLINE_MS || current.frames >= RESTORE_MAX_FRAMES;
    if (reached || current.settledAtBottom >= BOTTOM_SETTLE_FRAMES || timedOut) {
      job = undefined;
      return;
    }
    current.frame = raf(step);
  };

  const startJob = (depthKey: number) => {
    stopJob();
    const target = positions[depthKey];
    if (target == null) return;
    job = {
      target,
      start: performance.now(),
      frames: 0,
      settledAtBottom: 0,
      frame: 0,
      requested: 0
    };
    // the first frame runs on the rAF queue so growth arriving before the
    // first paint (the common virtual-list case) is re-asserted immediately;
    // an already-tall document reaches its target on that first frame
    job.frame = raf(step);
  };

  const unbind = [
    bindEvent(window, "scroll", () => {
      const d = depth();
      // while a restoration is driving the viewport, echoes of its own
      // scrollTo must neither overwrite the saved offset (that turned a
      // clamped intermediate position into a permanent one) nor count as a
      // takeover
      if (job) {
        if (!programmatic && Math.abs(window.scrollY - job.requested) > TAKEOVER_TOLERANCE_PX) {
          stopJob();
          if (d != null) {
            positions[d] = window.scrollY;
            try {
              sessionStorage.setItem(STORAGE_KEY, JSON.stringify(positions));
            } catch {}
          }
        }
        return;
      }
      if (d != null) positions[d] = window.scrollY;
    }),
    ...(["wheel", "touchmove", "keydown", "pointerdown"] as const).map(type =>
      bindEvent(window, type, cancelOnGesture, { passive: true } as AddEventListenerOptions)
    ),
    bindEvent(window, "pagehide", () => {
      stopJob();
      h.scrollRestoration = "auto";
      const d = depth();
      if (d != null) handedBack[d] = 1;
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(positions));
        sessionStorage.setItem(AUTO_KEY, JSON.stringify(handedBack));
      } catch {}
    }),
    bindEvent(window, "pageshow", e => {
      if ((e as PageTransitionEvent).persisted) manual();
    }),
    bindEvent(window, "load", () => deferred && (timer = setTimeout(claim))),
    () => clearTimeout(timer),
    () => stopJob()
  ];

  const restore = () => {
    if (pendingDepth == null) return;
    const targetDepth = pendingDepth;
    pendingDepth = undefined;
    startJob(targetDepth);
  };

  return {
    /**
     * When the adapter notifies a traversal: mark the target and restore once
     * the transition carrying it settles. The adapter notifies right before
     * the location write, in the same tick, so the settle is that write's —
     * a same-URL traversal included, which no location key would see.
     */
    onPop() {
      claim();
      stopJob();
      pendingDepth = depth();
      runWithOwner(null, () => onSettled(restore));
    },
    /** The initial page settled: restore a reload/back_forward arrival. */
    settled: () => restore(),
    /** Before a client navigation writes history: the entry it creates copies the current mode. */
    beforeWrite: claim,
    /** After a push: forward entries died, and this depth may be reused. */
    onPush() {
      stopJob();
      const d = depth();
      if (d != null) {
        for (const k in positions) +k >= d && delete positions[k];
        for (const k in handedBack) +k >= d && delete handedBack[k];
      }
    },
    create() {
      onCleanup(() => unbind.forEach(u => u()));
      // reload/back_forward document loads land on an existing entry (a fresh
      // navigation starts a new one and belongs at the top); the router calls
      // `settled` once the initial page has; a deferred arrival is the browser's
      if (deferred) {
        document.readyState === "complete" && claim();
        return;
      }
      const [nav] = performance.getEntriesByType?.("navigation") as PerformanceNavigationTiming[];
      if (nav && nav.type !== "navigate") pendingDepth = depth();
    }
  };
}

export type ScrollRestoration = ReturnType<typeof createScrollRestoration>;

/**
 * Threads restoration through a history adapter: pushes prune dead forward
 * entries, and adapter notifications (unblocked pops) mark the traversal
 * target. Notification runs after the adapter's depth bookkeeping, so the
 * marked depth is the entry being restored to.
 */
export function withScrollRestoration(
  history: RouterHistory,
  restoration: ScrollRestoration
): RouterHistory {
  return {
    ...history,
    set(next) {
      restoration.beforeWrite();
      history.set(next);
      next.replace || restoration.onPush();
    },
    init:
      history.init &&
      (notify =>
        history.init!(value => {
          restoration.onPop();
          notify(value);
        }))
  };
}
