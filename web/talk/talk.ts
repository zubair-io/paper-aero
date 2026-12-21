import { Component } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { PaDecision } from "../ui/decision";
import { atQuery, planChange, address } from "./words";
/**
 * Talk to it: the one talk bar of a goal. Everything goes into the goal's one
 * conversation. "@" picks a line (a child session); the message still goes to
 * the goal, addressed to that line, so the goal's agent can pass it on through
 * the existing follow-up path. Requests that would change the plan get a
 * decision card first.
 */
export class PaTalk {
  app: any;
  /** The goal session. */
  goal: any;
  /** Lines the user can @ (from goalGraph), and the one in focus. */
  lines: any[] = [];
  line: any = null;
  menu: any[] = [];
  pick = 0;
  confirm = "";
  get draft() {
    return this.app.drafts[this.goal?.id] || "";
  }
  set draft(v: string) {
    this.app.drafts[this.goal.id] = v;
  }
  get child() {
    return this.line && this.line.kind !== "trunk" ? this.line : null;
  }
  get placeholder() {
    if (this.child) return `Tell ${this.child.name}…`;
    return this.app.running(this.goal) ? "Tell this goal, or @ a line…" : "Tell this goal, or @ a line…";
  }
  get goalName() {
    const t = (this.goal?.task || "Goal").split("\n")[0];
    return t.length > 24 ? t.slice(0, 23).trimEnd() + "…" : t;
  }
  get canTalk() {
    return !!this.goal && !this.goal.parent_session_id && (!this.app.phone || this.app.data.canChat);
  }
  input(box) {
    this.app.fitChat(box);
    const q = atQuery(this.draft, box.selectionStart ?? this.draft.length);
    this.menu =
      q === null
        ? []
        : this.lines.filter((l) => l.kind !== "trunk" && l.name.toLowerCase().includes(q.toLowerCase())).slice(0, 6);
    this.pick = 0;
  }
  choose(l, box) {
    const at = box.selectionStart ?? this.draft.length;
    const before = this.draft.slice(0, at).replace(/@[^\s@]*$/, "");
    this.draft = before + this.draft.slice(at);
    this.line = l;
    this.menu = [];
    box.focus();
  }
  key(e, box) {
    if (this.menu.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        this.pick = (this.pick + (e.key === "ArrowDown" ? 1 : this.menu.length - 1)) % this.menu.length;
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        this.choose(this.menu[this.pick], box);
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        this.menu = [];
        return;
      }
    }
    if (e.key === "Backspace" && !this.draft && this.child) {
      this.line = null;
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      this.send(box);
    }
  }
  send(box, sure = false) {
    const text = this.draft.trim();
    if (!text || !this.canTalk) return;
    if (!sure && planChange(text)) {
      this.confirm = text;
      return;
    }
    this.confirm = "";
    this.draft = address(text, this.child);
    this.app.sendChat(box);
  }
}
Component({
  selector: "pa-talk",
  standalone: true,
  imports: [FormsModule, PaDecision],
  inputs: ["app", "goal", "lines", "line"],
  template: `    @if (canTalk) {
  @if (confirm) {
        <pa-decision
          [focus]="true"
          [small]="true"
          label="Changes the plan"
          verb="Change plan"
          [object]="confirm"
          why="This changes what the goal is doing, not just how. Checks already passed may need to run again."
          primary="Change the plan"
          secondary="Ask without changing"
          (act)="send(box, true)"
          (alt)="draft = 'Question only, do not change the plan: ' + confirm; confirm = ''; send(box, true)"
        />
      }
      <div class="talk" [class.on]="!!child">
        @if (menu.length) {
          <div class="atMenu" role="listbox" aria-label="Lines">
            @for (l of menu; track l.id; let i = $index) {
              <button role="option" [attr.aria-selected]="i === pick" [class.on]="i === pick" (mousedown)="$event.preventDefault(); choose(l, box)">
                <b>&#64;{{ l.name }}</b><small>{{ l.state }} · {{ l.model }}</small>
              </button>
            }
          </div>
        }
        @if (child) {
          <button class="atChip" [attr.aria-label]="'Talking to ' + child.name + '. Remove'" (click)="line = null">&#64;{{ child.name }}</button>
        } @else {
          <span class="toChip" [title]="goal.task">{{ goalName }}</span>
        }
        <textarea
          #box
          rows="1"
          aria-label="Message agent"
          [placeholder]="placeholder"
          [(ngModel)]="draft"
          (input)="input(box)"
          (keydown)="key($event, box)"
        ></textarea>
        <button
          class="send"
          aria-label="Send message"
          [disabled]="app.busy || app.sending || !draft.trim()"
          (click)="send(box)"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" /></svg>
        </button>
      </div>
    } @else if (app.phone) {
      <p class="talkOff">Talking is off. Turn on Allow chat on the Mac to talk from here.</p>
    }`,
})(PaTalk);
