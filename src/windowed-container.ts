// The chat transcript as a pi-tui container that renders only what is on screen (ticket 225). pi-tui's ScrollView asks its child for
// every line of the transcript and slices out the visible rows afterwards, so a session of 8,000 items re-parsed and re-wrapped
// 140,000-350,000 lines (1.7-3.4 s) to show about 50, on every toggle and on the first frame after a switch. This container asks
// only the items in (or near) the window for their lines; the others are blank lines of the height last measured, or an estimate
// when never measured. The window itself is covered in real lines: scrolling, it draws forward past the estimated window until
// the screen and a margin of real lines are covered, so items shorter than the estimate never show up as blank rows. Heights of
// unseen items are therefore approximate until they have been on screen once; the scrollbar is
// proportional to the estimate and corrects itself as they are seen.
import { Container, type Component } from "@earendil-works/pi-tui";

/** Where the viewer is looking, in lines of the whole transcript. */
export interface Viewport {
  /** First visible line. */
  top: number;
  /** Visible lines. */
  height: number;
  /** The view is pinned to the end of the transcript (new output scrolls into view). */
  following: boolean;
}

/** Lines rendered beyond each edge of the window, in screens, so a little scrolling does not reveal blanks. */
const MARGIN_SCREENS = 1;
/** What an item that has never been measured is assumed to be, until the average of those that have is known. */
const DEFAULT_HEIGHT = 6;

export class WindowedContainer extends Container {
  /** The viewer's window; without it (or with no height yet) everything is rendered, as a plain container does. */
  viewport?: () => Viewport | undefined;
  /**
   * The terminal's rows: the window is drawn at least this tall, since it can grow to it (and the margin then makes it roughly two
   * screens of real lines; when the chat is shorter than the terminal the margin overdaws a few chrome rows' worth - cheap, and
   * the scrollbar does not move). pi-tui's ScrollView learns its new height only after this render
   * (updateLayout runs once the child's lines are in, and asks for no second frame), so the viewport read here is the last
   * frame's: when the window grows (a popup closing over it, a taller terminal) a window that small would leave the newly shown
   * rows blank until the next render (ticket 386).
   */
  screenRows?: () => number;
  /**
   * Called when items above the window turned out taller or shorter than estimated while the viewer is not pinned to the end:
   * the viewer should scroll by this many lines to keep what it is looking at in place.
   */
  onShift?: (lines: number) => void;
  /** Items actually rendered by the last render (for tests and --timing). */
  lastRendered = 0;
  /** The width of the last render: what a transcript search renders items at to find a match's line (ticket 363). */
  lastWidth = 0;
  /** Changes a drawn item's lines before they are shown, same count (the transcript search highlights its match). */
  decorate?: (child: Component, lines: string[]) => string[];

  private readonly heights = new WeakMap<Component, number>();
  private readonly seen = new WeakSet<Component>();
  private measuredSum = 0;
  private measured = 0;

  override render(width: number): string[] {
    this.lastWidth = width;
    const seen = this.viewport?.();
    if (!seen || seen.height <= 0) {
      return this.renderAll(width);
    }
    const vp = { ...seen, height: Math.max(seen.height, this.screenRows?.() ?? 0) };
    const children = this.children;
    const n = children.length;
    // An item never seen is given a height once (the average of those measured so far) and keeps it until it is drawn, so the
    // total, and with it the scroll position, does not wobble as the average moves.
    const heights = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const child = children[i] as Component;
      let h = this.heights.get(child);
      if (h === undefined) {
        h = this.measured > 0 ? Math.max(1, Math.round(this.measuredSum / this.measured)) : DEFAULT_HEIGHT;
        this.heights.set(child, h);
      }
      heights[i] = h;
    }

    const margin = vp.height * MARGIN_SCREENS;
    // The items that are asked for their lines (the others stay blank at their last known height).
    const outs = new Array<string[] | undefined>(n);
    this.lastRendered = 0;
    const draw = (i: number): string[] => {
      const child = children[i] as Component;
      const rendered = child.render(width);
      const out = this.decorate ? this.decorate(child, rendered) : rendered;
      this.lastRendered++;
      this.measure(child, out.length);
      outs[i] = out;
      return out;
    };
    // where the window anchor sits in the estimates, its start, and how far drawn items above it moved from those estimates
    let anchor = -1;
    let anchorStart = 0;
    let shifted = 0;
    const estimated = heights.slice();
    if (vp.following) {
      // pinned to the end: draw backwards from the last item until a screen and a margin of real lines are covered
      let covered = 0;
      for (let i = n - 1; i >= 0 && covered < vp.height + margin; i--) {
        covered += draw(i).length;
      }
    } else {
      const from = Math.max(0, vp.top - margin);
      const to = vp.top + vp.height + margin;
      let offset = 0;
      for (let i = 0; i < n; i++) {
        const h = estimated[i] as number;
        if (anchor === -1 && offset + h > vp.top) {
          anchor = i;
          anchorStart = offset;
        }
        if (offset + h > from && offset < to) {
          draw(i);
        }
        offset += h;
      }
      if (anchor !== -1) {
        // Drawn items above the anchor may not be where the estimates put them: their real height replaced the estimate at
        // draw time, and the child output moves with them, so the window content sits at anchorStart plus the difference
        // (reported by onShift below, so the scroll can follow). The estimated window can also fall short of the screen
        // when the items beyond it are shorter than estimated, so: draw forward from the anchor in real lines until the
        // screen and its margin are covered, and shorter items never show up as blank rows.
        for (let i = 0; i < anchor; i++) {
          const out = outs[i];
          if (out) {
            shifted += out.length - (estimated[i] as number);
          }
        }
        let pos = anchorStart + shifted;
        for (let i = anchor; i < n && pos < vp.top + shifted + vp.height + margin; i++) {
          if (outs[i] === undefined) {
            draw(i);
          }
          pos += outs[i]?.length ?? (heights[i] as number);
        }
      }
    }

    const lines: string[] = [];
    const layout: Array<{ component: Component; height: number }> = [];
    for (let i = 0; i < n; i++) {
      const out = outs[i];
      if (out) {
        for (const line of out) {
          lines.push(line);
        }
        layout.push({ component: children[i] as Component, height: out.length });
      } else {
        const h = heights[i] as number;
        for (let k = 0; k < h; k++) {
          lines.push("");
        }
        layout.push({ component: children[i] as Component, height: h });
      }
    }
    this.mouse().mouseLayout = { width, children: layout };
    if (shifted !== 0 && !vp.following) {
      this.onShift?.(shifted);
    }
    return lines;
  }

  /** pi-tui's own record of child heights for mouse clicks (private in its types): kept in step so a click lands on the right item. */
  private mouse(): { mouseLayout?: { width: number; children: Array<{ component: Component; height: number }> } } {
    return this as never;
  }

  /** The height the layout uses for `child`: measured, or the one-time estimate render() would give it, so both agree on where things are. */
  private heightOf(child: Component): number {
    let h = this.heights.get(child);
    if (h === undefined) {
      h = this.measured > 0 ? Math.max(1, Math.round(this.measuredSum / this.measured)) : DEFAULT_HEIGHT;
      this.heights.set(child, h);
    }
    return h;
  }

  /**
   * The line `child` starts at, in the transcript's lines as the next render lays them out; undefined when it is not one of the
   * children. Scrolling there puts the item at the top of the window (ticket 363).
   */
  lineOffsetOf(child: Component): number | undefined {
    let offset = 0;
    for (const c of this.children) {
      if (c === child) {
        return offset;
      }
      offset += this.heightOf(c);
    }
    return undefined;
  }

  /**
   * Measure `child` and the items just above it, at `width`, until at least `above` lines of them are real: scrolling so a line of
   * `child` sits that far down the window then lands where it should, instead of where the estimates of unseen items put it (a
   * transcript search jumping into history, ticket 363). Those items are in the next window anyway, so the layout above it keeps
   * its estimates and the onShift anchor is undisturbed.
   */
  measureBefore(child: Component, above: number, width: number): void {
    const at = this.children.indexOf(child);
    let covered = 0;
    for (let i = at; i >= 0 && (i === at || covered < above); i--) {
      const c = this.children[i] as Component;
      const h = c.render(width).length;
      this.measure(c, h);
      if (i !== at) {
        covered += h;
      }
    }
  }

  /** The index of the item showing at transcript line `line`, by the same layout as lineOffsetOf. */
  indexAtLine(line: number): number {
    let offset = 0;
    for (let i = 0; i < this.children.length; i++) {
      offset += this.heightOf(this.children[i] as Component);
      if (offset > line) {
        return i;
      }
    }
    return Math.max(0, this.children.length - 1);
  }

  /** An item was drawn: its height is now real, and goes into the average that unseen items are guessed from. */
  private measure(child: Component, height: number): void {
    if (this.seen.has(child)) {
      this.measuredSum += height - (this.heights.get(child) ?? height);
    } else {
      this.seen.add(child);
      this.measuredSum += height;
      this.measured++;
    }
    this.heights.set(child, height);
  }

  private renderAll(width: number): string[] {
    this.lastRendered = this.children.length;
    if (this.decorate) {
      const lines: string[] = [];
      const layout: Array<{ component: Component; height: number }> = [];
      for (const child of this.children) {
        const out = this.decorate(child, child.render(width));
        lines.push(...out);
        layout.push({ component: child, height: out.length });
        this.measure(child, out.length);
      }
      this.mouse().mouseLayout = { width, children: layout };
      return lines;
    }
    const lines = super.render(width);
    const layout = this.mouse().mouseLayout?.children;
    if (layout) {
      for (const { component, height } of layout) {
        this.measure(component, height);
      }
    }
    return lines;
  }
}
