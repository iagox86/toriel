// Paste and copy for the controller: ctrl-v (text or image), middle-click paste
// of the primary selection, and copying a selection out.
import { fmtBytes, MAX_IMAGE_BYTES } from "./attachments.ts";
import { Clipboard, copyFailureMessage, isTextType } from "./clipboard.ts";
import type { Host } from "./host.ts";
import { osc52Output, osc52Result } from "./osc52.ts";

/** Where a paste goes. The secret prompt comes first: while it is open nothing pasted may reach the chat box (ticket 388). */
export interface PasteRoute {
  /** Whether the chat box takes a paste: not while a panel or dialog is waiting for its own keys. */
  canPaste(): boolean;
  /** Which opening of the secret prompt is on screen (each open() is a new one), or undefined when none is. */
  secretTurn(): number | undefined;
  /** Text into the open secret prompt. */
  pasteSecret(text: string): void;
}

/** Where a paste was going when it started: the read is async, and by the time it returns the screen may have changed. */
type PasteStart = { secret: number | undefined };

export class ClipboardActions {
  readonly clipboard: Clipboard;

  private readonly h: Host;
  private readonly route: PasteRoute;

  constructor(host: Host, route: PasteRoute, clipboard = new Clipboard()) {
    this.h = host;
    this.route = route;
    this.clipboard = clipboard;
  }

  private hasTarget(): boolean {
    return this.route.secretTurn() !== undefined || this.route.canPaste();
  }

  private start(): PasteStart {
    return { secret: this.route.secretTurn() };
  }

  /**
   * Text where it belongs once the clipboard read is back. A paste started in a secret prompt goes into that same prompt or
   * nowhere: closed meanwhile (enter on an empty prompt, esc), the text is likely a key, and the chat box would show it and the
   * next enter send it. A paste started at the chat box goes into a secret prompt that opened meanwhile (harmless), else into
   * the chat box the way a terminal paste would put it, if it still takes one.
   */
  private insertPaste(text: string, from: PasteStart): void {
    const now = this.route.secretTurn();
    if (from.secret !== undefined && now !== from.secret) {
      this.h.notify(now === undefined ? "the prompt closed before the paste arrived, so it was left out" : "a different prompt is on screen now, so the paste was left out");
    } else if (now !== undefined) {
      this.route.pasteSecret(text);
    } else if (this.route.canPaste()) {
      this.h.editor.pasteText(text);
    } else {
      this.h.notify("a panel opened before the paste arrived, so it was left out");
    }
    this.h.tui.requestRender();
  }

  /** ctrl-v: the clipboard's text, or its image. */
  async paste(): Promise<void> {
    if (!this.hasTarget()) {
      return;
    }
    if (this.clipboard.problem) {
      this.h.notify(`paste is off: ${this.clipboard.problem}`);
      return;
    }
    const from = this.start();
    const types = await this.clipboard.types("clipboard");
    if (types.some(isTextType)) {
      const text = await this.clipboard.readText("clipboard");
      if (text) {
        this.insertPaste(text, from);
        return;
      }
    }
    if (from.secret !== undefined || this.route.secretTurn() !== undefined) {
      this.h.notify(types.some(isTextType) ? "the clipboard is empty (nothing to paste)" : "only text can be pasted into this prompt");
      return;
    }
    await this.pasteImage();
  }

  /** The clipboard's image goes in as a marker in the chat box; the picture travels with the message. */
  private async pasteImage(): Promise<void> {
    if (this.h.switching.isOpen || !this.h.viewing) {
      this.h.notify("images can only be pasted inside a session");
      return;
    }
    const meta = this.h.metaForPath(this.h.viewing);
    if (meta?.acceptsImages === false) {
      this.h.notify(`${meta.model.split("/").pop()} does not take images - pick a model that does (/model)`);
      return;
    }
    const image = await this.clipboard.readImage();
    if (!image) {
      this.h.notify("the clipboard is empty (nothing to paste)");
      return;
    }
    if (image.data.length > MAX_IMAGE_BYTES) {
      this.h.notify(`that image is ${fmtBytes(image.data.length)}; the limit is ${fmtBytes(MAX_IMAGE_BYTES)}`);
      return;
    }
    if (this.route.secretTurn() !== undefined || !this.route.canPaste()) {
      // a prompt or panel opened while the image was read: the marker is not text for it
      this.h.notify("a prompt or panel opened before the image arrived, so it was left out");
      return;
    }
    this.h.editor.pasteText(this.h.attachments.add(image.mimeType, image.data));
    this.h.tui.requestRender();
    this.h.notify(`image attached (${fmtBytes(image.data.length)}) - it goes with your next message`);
  }

  /**
   * Middle click: paste whatever was last highlighted anywhere (the primary
   * selection). Returns false when there is no clipboard tool, so the click
   * goes on to the terminal layer as if toriel did not know about it.
   */
  onMiddleClick(): boolean {
    if (!this.clipboard.available) {
      // said, not silent: the click still goes on to the terminal layer
      if (this.hasTarget()) {
        this.h.notify(`middle-click paste is off: ${this.clipboard.problem}`);
      }
      return false;
    }
    if (this.hasTarget()) {
      void this.pastePrimary();
    }
    return true;
  }

  private async pastePrimary(): Promise<void> {
    const from = this.start();
    const text = await this.clipboard.readText("primary");
    if (text) {
      this.insertPaste(text, from);
    }
  }

  /** Text selected in toriel goes to the clipboard and the primary selection, so ctrl-v and middle click both get it. */
  async copyText(text: string): Promise<boolean | string> {
    if (!this.clipboard.available) {
      // no clipboard tool (typically over ssh): ask the terminal, which never says whether it did
      this.h.tui.terminal.write(osc52Output(text));
      return osc52Result();
    }
    const ok = await this.clipboard.writeText(text, ["clipboard", "primary"]);
    return ok ? true : copyFailureMessage(this.clipboard.backend);
  }
}
