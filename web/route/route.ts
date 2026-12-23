import {
  Component,
  ChangeDetectorRef,
  inject,
  ElementRef,
  ViewEncapsulation,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import template from "./route.html";
import style from "./route.css";

export class Route {
  app: any;
  cd = inject(ChangeDetectorRef);
  root = inject(ElementRef);
  items: any[] = [];
  turns: any[] = [];
  feed: any = {};
  rows: any[] = [];
  pid = "";
  error = "";
  loadError = "";
  pending: Record<string, number> = {};
  get attention() {
    const goals = this.feed.goals || [];
    return (
      goals.find((g) => g.pending || g.status === "waiting_approval") ||
      goals.find((g) => g.needs)
    );
  }
  async selectProvider(endpoint) {
    if (await this.run("workProvider", { endpoint })) this.hide();
  }
  filter = "";
  draft = "";
  objective = "";
  kind = "Build";
  parent: any;
  busy = false;
  sequence = 0;
  timer: any;
  panel = "";
  selected = 0;
  get demo() {
    return this.app.study;
  }
  get current() {
    return this.items.find((i) => i.number === this.selected);
  }
  get goal() {
    return this.feed.goals?.find((g) => g.id === this.current?.session);
  }
  get next() {
    const list = [
      ...this.items,
      { number: 0, objective: this.app.project.name },
    ];
    return list[
      (list.findIndex((i) => i.number === this.selected) + 1) % list.length
    ];
  }
  get hasParentSession() {
    return this.items.some(
      (i) => i.number === this.current?.parent && !i.phase && i.session,
    );
  }
  get photos() {
    return this.demo?.example === this.selected;
  }
  get locked() {
    return this.app.phone && !this.app.data.canChat;
  }
  get provider() {
    return this.app.data.endpoints.find(
      (e) => e.id === this.app.coordinator[this.pid],
    );
  }
  get models() {
    return this.app.data.endpoints.filter((e) =>
      ["ollama", "openai", "compatible"].includes(e.kind),
    );
  }
  get action() {
    if (this.photos) return this.demo.action;
    const i = this.current;
    if (!i && this.attention) {
      const g = this.attention;
      if (g.pending || g.status === "waiting_approval") return "Review request";
      return g.status === "review" ? "Inspect evidence" : "Investigate stop";
    }
    if (!i)
      return this.items.length || this.app.phone
        ? "Browse work"
        : "What should we build?";
    if (i.phase)
      return i.phase === "blocked"
        ? "Inspect blocker"
        : i.phase === "review"
          ? "Review results"
          : "Inspect progress";
    if (i.decision) return "Review closed work";

    if (!i.session) return this.app.phone ? "View request" : "Plan this work";
    if (this.goal?.pending || i.status === "waiting_approval")
      return "Review request";
    if (i.status === "review" || i.status === "completed")
      return "Inspect evidence";
    return ["failed", "blocked", "paused", "killed"].includes(i.status)
      ? "Investigate stop"
      : "Open session";
  }
  ngOnInit() {
    this.timer = setInterval(() => {
      if (!document.hidden && !this.busy) this.load();
    }, 4500);
  }
  ngDoCheck() {
    if (this.pid !== this.app.pid) {
      this.pid = this.app.pid;
      this.selected = this.app.focusWork[this.pid] ?? 0;
      this.draft = this.app.routeDraft[this.pid] || "";
      this.error = this.loadError = "";
      this.rows = [];
      this.items = [];
      this.turns = [];
      this.feed = {};
      this.panel = "";
      this.load();
    }
  }
  ngOnDestroy() {
    clearInterval(this.timer);
    this.sequence++;
  }
  async load() {
    const id = this.pid,
      seq = ++this.sequence;
    try {
      const [data, feed] = await Promise.all([
        this.app.api("workList", { id, preferences: !this.app.phone }),
        this.app.api("homeFeed", { id }),
      ]);
      if (seq !== this.sequence || id !== this.app.pid) return;
      this.loadError = "";
      if (!this.demo && !this.app.phone)
        this.app.coordinator[id] = data.endpoint || "";
      this.items = data.items;
      this.turns = data.turns;
      this.feed = feed;
      if (!this.current) this.selected = 0;
      this.rebuild();
    } catch (e) {
      if (seq === this.sequence) this.loadError = e.message;
    }
    this.cd.markForCheck();
  }
  rebuild() {
    const i = this.current;
    if (this.photos) {
      this.rows = [...this.demo.rows];
      return;
    }
    const events: any[] = [];
    for (const t of [...this.turns].reverse()) {
      if (i && t.work !== i.number) continue;
      events.push({ t: t.t, text: t.content, user: true, turn: t });
      if (t.failure)
        events.push({ t: t.t, text: t.failure + " · Open history", turn: t });
      if (t.answer) events.push({ t: t.t, text: t.answer, turn: t });
    }
    for (const w of [...this.items].reverse()) {
      if (!i || w === i || w.parent === i.number)
        events.push({
          t: w.created,
          item: w,
          text: w.phase
            ? w.objective + " · " + w.phase
            : w.objective.toLowerCase().startsWith(w.kind.toLowerCase() + " ")
              ? w.objective.slice(w.kind.length + 1)
              : w.objective,
          branch: !!i && w !== i,
        });
    }
    if (i?.phase && i.detail)
      events.push({ t: i.updated, text: i.detail, workDetail: true });
    for (const r of [...(this.feed.reports || [])].reverse()) {
      if (this.items.some((w) => w.phase && w.session === r.goal)) continue;
      if (!i || (!i.linked && r.goal === i.session))
        events.push({ ...r, text: (i ? "" : r.goalTitle + " · ") + r.text });
    }
    this.rows = events.sort((a, b) => a.t - b.t);
  }
  choose(n) {
    this.app.focusWork[this.pid] = this.selected = n;
    this.rebuild();
    this.hide();
    this.root.nativeElement.shadowRoot.querySelector("main").scrollTop = 0;
  }
  show(panel) {
    this.panel = panel;
    this.filter = "";
    const dialog = this.root.nativeElement.shadowRoot.querySelector("dialog");
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() =>
      dialog.querySelector("textarea,input")?.focus(),
    );
  }
  hide() {
    this.panel = "";
    this.root.nativeElement.shadowRoot.querySelector("dialog").close();
  }
  clock(r) {
    return (
      r.time ||
      new Date(r.t * 1000).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      })
    );
  }
  matches(s) {
    return s.toLowerCase().includes(this.filter.toLowerCase());
  }
  recipe = "sources";
  withPrd = false;
  async coordinate() {
    if (!this.provider || !this.objective.trim()) return;
    const result = await this.run("coordinate", {
      endpoint: this.provider.id,
      text: this.objective.trim(),
      recipe: this.recipe,
      prd: this.withPrd,
      confirm: true,
    });
    if (result) {
      if (this.draft.trim() === this.objective.trim()) this.save("");
      this.choose(result.number);
    }
  }
  state(i) {
    const label =
      { completed: "Session ended", waiting_approval: "Waiting for approval" }[
        i.status
      ] ||
      i.status?.replaceAll("_", " ") ||
      "Planned";
    return i.linked
      ? [i.decision, "Shared session", label].filter(Boolean).join(" · ")
      : i.decision || i.phase || label;
  }
  inspect(r) {
    if (r.workDetail) this.show("Request");
    else if (r.item) this.choose(r.item.number);
    else if (r.goal) this.app.go("session", r.goal);
    else if (this.photos) this.show("Compare");
    else this.show("Conversation");
  }
  primary() {
    const i = this.current;
    if (this.photos) {
      this.demo.advance(this);
      return;
    }
    if (!i) {
      if (this.attention) {
        this.app.go(
          this.action === "Inspect evidence" ? "proof" : "session",
          this.attention.id,
        );
        return;
      }
      if (this.items.length || this.app.phone) this.show("Work");
      else this.plan();
      return;
    }
    if (i.phase || i.decision || !i.session) {
      this.show("Request");
      return;
    }
    this.app.go(
      this.action === "Inspect evidence" ? "proof" : "session",
      i.session,
    );
  }
  plan(fix = false, text = this.draft) {
    this.recipe = "sources";
    this.withPrd = false;
    this.objective = text;
    this.parent = fix ? this.current : null;
    this.kind =
      fix || /\b(fix|repair|bug)\b/i.test(text)
        ? "Fix"
        : /\b(investigate|research|diagnose)\b/i.test(text)
          ? "Investigate"
          : /\b(change|rename|update)\b/i.test(text)
            ? "Change"
            : "Build";
    this.show("Track work");
  }
  async run(op, params) {
    if (this.busy) return;
    const id = this.pid;
    this.busy = true;
    this.error = "";
    try {
      const result = await this.app.api(op, { id, ...params });
      if (this.pid !== id) return;
      await this.load();
      if (this.pid === id) return result;
    } catch (e) {
      if (id === this.pid) {
        this.error = e.message;
        await this.load();
      }
    } finally {
      this.busy = false;
      this.cd.markForCheck();
    }
  }
  async track() {
    const text = this.objective.trim();
    if (!text) return;
    const n = await this.run("workTrack", {
      text,
      kind: this.kind,
      parent: this.parent?.number,
    });
    if (n) {
      if (this.draft.trim() === text) this.save("");
      this.choose(n);
      this.show("Request");
    }
  }
  save(v) {
    this.app.routeDraft[this.pid] = this.draft = v;
  }
  composeKey(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.isComposing && !e.shiftKey) {
      e.preventDefault();
      this.send();
    }
  }
  async send() {
    const text = this.draft.trim();
    if (!text || this.locked) return;
    if (
      !this.app.phone &&
      /^(?:(?:can|could|would) you )?(please )?(build|implement|investigate|fix|create|change|rename|diagnose|add|repair)\b/i.test(
        text,
      )
    ) {
      this.plan(
        !!this.current &&
          /^(?:(?:can|could|would) you )?(please )?(repair|fix)\b/i.test(text),
      );
      return;
    }
    const work = this.selected || undefined;
    if (this.demo || this.app.phone) this.choose(0);
    const failed = this.turns.find(
      (t) => t.content === text && (t.work || undefined) === work,
    );
    this.save("");
    await this.ask(
      text,
      work,
      this.provider && failed?.failure ? failed.id : undefined,
    );
  }
  async ask(text, work, retry?) {
    const id = this.pid,
      endpoint = this.provider?.id;
    this.pending[id] = (this.pending[id] || 0) + 1;
    this.error = "";
    let failed = false;
    try {
      await this.app.api("workAsk", { id, text, work, endpoint, retry });
    } catch (e) {
      failed = true;
      if (this.pid === id) this.error = e.message;
    } finally {
      this.pending[id]--;
      if (this.pid === id) await this.load();
      if (
        failed &&
        !retry &&
        !this.app.routeDraft[id] &&
        !(
          this.pid === id &&
          this.turns.some((t) => t.content === text && t.failure)
        )
      ) {
        this.app.routeDraft[id] = text;
        if (this.pid === id) this.draft = text;
      }
      this.cd.markForCheck();
    }
  }
  async update(action) {
    const i = this.current;
    const n = await this.run("workUpdate", { number: i.number, action });
    if (!n) return;
    this.choose(n);
    if (action === "continue") this.follow();
  }
  follow() {
    const i = this.current;
    const old = this.app.drafts[i.session] || "";
    const text = "#" + i.number + " " + i.objective;
    if (!old.includes(text))
      this.app.drafts[i.session] = [old, text].filter(Boolean).join("\n");
    this.app.go("session", i.session);
  }
  start() {
    if (!this.app.canCompose) {
      this.app.go("endpoints");
      return;
    }
    const a = this.app,
      i = this.current;
    a.go("new");
    a.workNumber = i.number;
    a.previousWork = {
      task: a.task,
      brief: a.brief,
      goalMode: a.goalMode,
      milestones: a.milestones,
      goalReview: a.goalReview,
    };
    a.task = i.objective;
    a.brief = "";
    a.goalMode = i.kind === "Build";
    a.goalReview = true;
    a.milestones = [
      { title: "", check: "", mac: "", routes: "", rawFiles: null },
    ];
  }
  key(e) {
    if (
      e.isComposing ||
      this.panel ||
      ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(
        e.composedPath()[0].tagName,
      )
    )
      return;
    if (e.key === "Enter" || (this.photos && e.key === " ")) {
      e.preventDefault();
      e.key === " " ? this.show("Compare") : this.primary();
    }
    if (e.key === "ArrowRight") this.choose(this.next.number);
  }
}
Component({
  selector: "pa-route",
  standalone: true,
  imports: [FormsModule],
  inputs: ["app"],
  encapsulation: ViewEncapsulation.ShadowDom,
  host: { "(document:keydown)": "key($event)" },
  styles: [style],
  template,
})(Route);
