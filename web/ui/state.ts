import { Component } from "@angular/core";
import { statusOf, GLYPH_TEXT } from "./status";
/** A status word with its glyph: <pa-state [session]="s" /> or [glyph]+[word]. */
export class PaState {
  session: any;
  glyph = "";
  word = "";
  text = GLYPH_TEXT;
  get view() {
    if (this.glyph) return { g: this.glyph, word: this.word };
    return statusOf(this.session);
  }
}
Component({
  selector: "pa-state",
  standalone: true,
  inputs: ["session", "glyph", "word"],
  template: `<span class="state" [class.ask]="view.g === 'ask'"
    ><i class="g g-{{ view.g }}" aria-hidden="true">{{ text[view.g] }}</i
    >{{ view.word }}</span
  >`,
})(PaState);
