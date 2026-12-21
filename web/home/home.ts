import { Component, ChangeDetectorRef, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { PaDecision } from "../ui/decision";
import { PaState } from "../ui/state";
import { PaApprovals } from "../needs/approvals";
import { GLYPH_TEXT } from "../ui/status";
import { atQuery, address } from "../talk/words";
import { timeline, targets, lineGlyph, short, needsYou, Goal, Entry } from "./feed";

/**
 * Home: the main conversation with Paper Aero, one per project.
 *
 * It never runs work itself, so it is always free. What you say without an @
 * becomes a note and an offer to open a goal for it. "@" sends to a goal, or
 * to a line through its goal. Each goal posts one-line reports here when
 * something changes, and approvals that need you show inline.
 */
export class PaHome {
  app: any;
  cd = inject(ChangeDetectorRef);
  goals: Goal[] = [];
  entries: Entry[] = [];
  error = "";
  loaded = false;
  timer: any;
  seen = "";
  draft = "";
  menu: ReturnType<typeof targets> = [];
  pick = 0;
  to: ReturnType<typeof targets>[number] | null = null;
  offer = "";
  sending = false;
  text = GLYPH_TEXT;
  lineGlyph = lineGlyph;
  short = short;
  get need() {
    return needsYou(this.goals);
  }
  get canTalk() {
    return !this.app.phone || this.app.data.canChat;
  }
  get placeholder() {
    if (this.to?.kind === "line") return `Tell ${this.to.name}…`;
    if (this.to) return `Tell ${this.to.name}…`;
    return "Tell Paper Aero, or @ a goal or a line…";
  }
  ngOnInit() {
    this.load();
    this.timer = setInterval(() => !document.hidden && this.load(), 4000);
  }
  /** Switching project keeps this component; start over for the new one. */
  ngDoCheck() {
    if (this.app.pid && this.app.pid !== this.pid) {
      this.goals = [];
      this.entries = [];
      this.seen = "";
      this.loaded = false;
      this.to = null;
      this.offer = "";
      this.load();
    }
  }
  pid = "";
  ngOnDestroy() {
    clearInterval(this.timer);
  }
  async load() {
    const project = this.app.pid;
    if (!project) return;
    this.pid = project;
    try {
      const data = await this.app.api("homeFeed", { id: project });
      if (project !== this.app.pid) return;
      const key = JSON.stringify(data);
      if (key !== this.seen) {
        const atEnd = this.atEnd();
        this.seen = key;
        this.goals = data.goals || [];
        this.entries = timeline(data.notes || [], data.reports || []);
        this.app.homeLast = this.entries.filter((e) => e.who === "goal").pop() || null;
        if (atEnd || !this.loaded) this.bottom();
      }
      this.loaded = true;
      this.error = "";
    } catch (e) {
      this.error = e.message;
    }
    this.cd.markForCheck();
  }
  atEnd() {
    const log = document.querySelector(".hlog");
    return !log || log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }
  bottom() {
    requestAnimationFrame(() => {
      const log = document.querySelector(".hlog");
      if (log) log.scrollTop = log.scrollHeight;
    });
  }
  clock(t: number) {
    return new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  session(id: string) {
    return this.app.sessions.find((s) => s.id === id);
  }
  open(goal: string) {
    if (this.session(goal)) this.app.go("session", goal);
  }
  openLine(g: Goal) {
    if (this.session(g.id)) this.app.go("map", g.id);
  }
  input(box) {
    this.app.fitChat(box);
    const q = atQuery(this.draft, box.selectionStart ?? this.draft.length);
    this.menu = q === null ? [] : targets(this.goals, q);
    this.pick = 0;
  }
  choose(t, box) {
    const at = box.selectionStart ?? this.draft.length;
    this.draft = this.draft.slice(0, at).replace(/@[^\s@]*$/, "") + this.draft.slice(at);
    this.to = t;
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
    if (e.key === "Escape" && this.to) {
      e.stopPropagation();
      this.to = null;
      return;
    }
    if (e.key === "Backspace" && !this.draft && this.to) {
      this.to = null;
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      this.send(box);
    }
  }
  send(box) {
    const text = this.draft.trim();
    if (!text || !this.canTalk || this.sending || this.app.busy) return;
    const to = this.to,
      project = this.app.pid;
    const goal = to ? this.session(to.goal.id) : null;
    if (to && !goal) {
      this.error = "That goal is not loaded yet. Try again in a moment.";
      return;
    }
    this.sending = true;
    this.app.act(async () => {
      try {
        if (goal) {
          await this.app.api("chat", {
            id: goal.id,
            text: address(text, to!.kind === "line" ? to!.line! : null),
            project: goal.project_id,
            endpoint: goal.endpoint_id,
            currentModel: goal.model,
          });
          await this.app.api("homeSay", { id: project, text: `@${to!.name}: ${text}` });
        } else {
          await this.app.api("homeSay", { id: project, text });
          this.offer = text;
        }
        if (this.draft.trim() === text) {
          this.draft = "";
          box.style.height = "auto";
        }
        await this.load();
        this.bottom();
      } finally {
        this.sending = false;
        this.cd.markForCheck();
      }
    });
  }
  /** Opens the goal form with this text, where you choose its model and checks. */
  setup() {
    const text = this.offer;
    const nl = text.indexOf("\n");
    const first = (nl < 0 ? text : text.slice(0, nl)).trim();
    const title = first.length > 120 ? first.slice(0, 119) + "…" : first;
    this.app.task = title;
    this.app.brief = title === text.trim() ? "" : text.trim();
    this.app.goalMode = true;
    this.offer = "";
    this.app.go("new");
  }
}
Component({
  selector: "pa-home",
  standalone: true,
  imports: [FormsModule, PaDecision, PaState, PaApprovals],
  inputs: ["app"],
  template: `<section class="home" aria-label="Paper Aero">
  <div class="hmain">
    <header class="hhead">
      <h2>Paper Aero</h2>
      <small>One conversation for {{ app.project?.name }}. Say a goal to start one; goals report here.</small>
    </header>
    <ol class="hlog" aria-live="polite">
      @for (e of entries; track e.key) {
        @if (e.who === "you") {
          <li class="hy"><p>{{ e.text }}</p><small>{{ clock(e.t) }}</small></li>
        } @else {
          <li class="hr" [class.ask]="e.g === 'ask'">
            <i class="g g-{{ e.g }}" aria-hidden="true">{{ text[e.g!] }}</i>
            <span><button class="hgoal" (click)="open(e.goal!)">{{ short(e.goalTitle || "Goal") }}</button>
            {{ e.text }}</span>
            <small>{{ clock(e.t) }}</small>
          </li>
        }
      } @empty {
        @if (loaded) {
          <li class="hempty">Nothing here yet. Tell Paper Aero what you want done, and it opens a goal for it.</li>
        } @else {
          <li class="hempty">Loading…</li>
        }
      }
    </ol>
    @if (error) {
      <p role="alert">⚠ {{ error }}</p>
    }
    <pa-approvals [app]="app" [quiet]="true" />
    @if (offer && !app.phone) {
      <pa-decision
        [focus]="true"
        [small]="true"
        label="New goal"
        verb="Start"
        [object]="offer"
        why="Paper Aero opens a goal for this. You choose its model and checks before anything runs."
        primary="Set up this goal"
        secondary="Keep as a note"
        (act)="setup()"
        (alt)="offer = ''"
      />
    }
    @if (canTalk) {
      <div class="talk" [class.on]="!!to">
        @if (menu.length) {
          <div class="atMenu" role="listbox" aria-label="Goals and lines">
            @for (t of menu; track t.id; let i = $index) {
              <button role="option" [attr.aria-selected]="i === pick" [class.on]="i === pick" (mousedown)="$event.preventDefault(); choose(t, box)">
                <b>&#64;{{ t.name }}</b><small>{{ t.kind === "goal" ? "Goal" : "Line of " + short(t.goal.title, 22) }}</small>
              </button>
            }
          </div>
        }
        @if (to) {
          <button class="atChip" [attr.aria-label]="'Talking to ' + to.name + '. Remove'" (click)="to = null">&#64;{{ to.name }}</button>
        } @else {
          <span class="toChip">Paper Aero</span>
        }
        <textarea
          #box
          rows="1"
          aria-label="Message Paper Aero"
          [placeholder]="placeholder"
          [(ngModel)]="draft"
          (input)="input(box)"
          (keydown)="key($event, box)"
        ></textarea>
        <button class="send" aria-label="Send to Paper Aero" [disabled]="sending || app.busy || !draft.trim()" (click)="send(box)">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" /></svg>
        </button>
      </div>
    } @else {
      <p class="talkOff">Talking is off. Turn on Allow chat on the Mac to talk from here.</p>
    }
  </div>
  <nav class="hrail" aria-label="Goals">
    <h3>Goals</h3>
    @for (g of goals; track g.id) {
      <div class="hg" [class.need]="g.id === need">
        <button class="hgt" (click)="open(g.id)">
          <span>{{ g.title }}</span>
          <small><pa-state [session]="g" />@if (g.proof.total) { · proof {{ g.proof.passed }}/{{ g.proof.total }} }</small>
        </button>
        @if (g.lines.length) {
          <div class="hchips">
            @for (l of g.lines; track l.id) {
              <button class="lc" (click)="openLine(g)" [attr.aria-label]="l.name + ', ' + l.state">
                <i class="g g-{{ lineGlyph(l.state) }}" aria-hidden="true">{{ text[lineGlyph(l.state)] }}</i>{{ l.name }}
              </button>
            }
          </div>
        }
      </div>
    } @empty {
      <small>No goals yet.</small>
    }
  </nav>
</section>`,
})(PaHome);
