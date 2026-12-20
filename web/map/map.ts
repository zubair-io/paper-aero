import { Component, ChangeDetectorRef, inject } from "@angular/core";
import { PaDecision } from "../ui/decision";
import { PaState } from "../ui/state";
import { PaGoalTabs } from "../goal/tabs";
import { PaTalk } from "../talk/talk";
import { PaApprovals } from "../needs/approvals";
import { layout, strip, clock, day, labelled, Graph } from "./layout";

/** Loads goalGraph for the goal in focus and keeps it fresh while the page is open. */
export class GraphView {
  app: any;
  graph: Graph | null = null;
  error = "";
  cd = inject(ChangeDetectorRef);
  timer: any;
  seen = "";
  get goal() {
    return this.app.current;
  }
  ngOnInit() {
    this.load();
    this.timer = setInterval(() => !document.hidden && this.load(), 4000);
  }
  ngOnDestroy() {
    clearInterval(this.timer);
  }
  async load() {
    const g = this.goal;
    if (!g) return;
    try {
      const data = await this.app.api("goalGraph", { id: g.id, project: g.project_id });
      const key = JSON.stringify(data);
      if (key !== this.seen) {
        this.seen = key;
        this.graph = data;
        this.loaded();
      }
      this.error = "";
    } catch (e) {
      this.error = e.message;
    }
    this.cd.markForCheck();
  }
  loaded() {}
  project() {
    return this.app.data.projects.find((p) => p.id === this.goal?.project_id)?.name || "";
  }
}

export class PaMap extends GraphView {
  sel = "";
  shape: ReturnType<typeof layout> | null = null;
  rail: ReturnType<typeof strip> | null = null;
  clock = clock;
  day = day;
  labelled = labelled;
  get narrow() {
    return this.app.phone || window.innerWidth < 760;
  }
  loaded() {
    this.shape = layout(this.graph!);
    this.rail = strip(this.graph!);
    if (!this.sel || !this.graph!.lines.some((l) => l.id === this.sel)) this.sel = this.focusLine();
  }
  /** The line to look at first: one that needs you, else one that failed, else the newest open line, else the trunk. */
  focusLine() {
    const g = this.graph!;
    const ask = g.stations.find((s) => s.kind === "approval" && s.result === "pending");
    if (ask) return ask.line;
    const open = [...g.lines].reverse().find((l) => l.state === "open" && l.kind !== "trunk");
    return open?.id || g.lines[0]?.id || "";
  }
  get line() {
    return this.graph?.lines.find((l) => l.id === this.sel) || null;
  }
  get parentName() {
    const l = this.line;
    return this.graph?.lines.find((x) => x.id === l?.parent)?.name || "";
  }
  stationsOf(id: string) {
    return (this.graph?.stations || []).filter((s) => s.line === id || s.from === id).slice().reverse();
  }
  get deadEnds() {
    return (this.graph?.lines || []).filter((l) => l.state === "dead" && l.id !== this.sel);
  }
  stroke(d) {
    if (d.id === this.sel && d.line.kind !== "trunk") return "var(--mk)";
    if (d.dead) return "rgba(var(--ink),.32)";
    return d.line.kind === "trunk" ? "var(--i1)" : "rgba(var(--ink),.64)";
  }
  width(d) {
    return d.line.kind === "trunk" ? 10 : 7;
  }
  textFill(id: string, dead = false) {
    return id === this.sel && id !== this.graph?.lines[0]?.id ? "var(--act)" : dead ? "rgba(var(--ink),.64)" : "var(--i1)";
  }
  select(id: string) {
    this.sel = id;
  }
  lineKey(e: KeyboardEvent, id: string) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      this.select(id);
    }
  }
  aria(l) {
    const st = { merged: "merged", dead: "dead end", open: "running", review: "waiting for your review", landed: "landed", failed: "failed", stopped: "stopped" }[l.state] || l.state;
    return `${l.kind === "trunk" ? "Trunk, the goal" : l.name}: ${st}, started ${clock(l.start)}${l.git ? "" : ", no Git ref"}`;
  }
  short(t: string, n = 22) {
    return t.length > n ? t.slice(0, n - 1).replace(/…$/, "") + "…" : t;
  }
  /** Phone strip: a child runs beside its parent between its merge (top) and its fork (bottom). */
  stripPath(s) {
    const x = 10 + s.col * 18,
      px = 10 + s.parentCol * 18;
    const top = s.line.state === "open" || s.line.state === "review" ? 0 : 28 + s.to * 56;
    const bottom = 28 + s.from * 56;
    if (s.line.kind === "trunk") return `M${x} ${top} V${bottom}`;
    const merged = s.line.state === "merged";
    const d = Math.abs(x - px); // 45°
    const a = merged ? `M${px} ${top} L${x} ${top + d}` : `M${x} ${top}`;
    return `${a} V${Math.max(top + d, bottom - d)} L${px} ${bottom}`;
  }
  stripStroke(l) {
    if (l.id === this.sel && l.kind !== "trunk") return "var(--mk)";
    if (l.state === "dead") return "rgba(var(--ink),.32)";
    return l.kind === "trunk" ? "var(--i1)" : "rgba(var(--ink),.64)";
  }
  lineName(id: string) {
    return this.graph?.lines.find((l) => l.id === id)?.name || "";
  }
  stateWord(l) {
    return { merged: "merged", dead: "dead end", open: "running", review: "ready for review", landed: "landed", failed: "failed", stopped: "stopped" }[l.state] || l.state;
  }
}
Component({
  selector: "pa-map",
  standalone: true,
  imports: [PaDecision, PaState, PaGoalTabs, PaTalk, PaApprovals],
  inputs: ["app"],
  template: `@if (goal; as g) {
  <div class="gpage">
    <div class="gmain">
      <p class="lbl">
        {{ project() }}@if (graph) { · {{ graph.summary.lines }} {{ graph.summary.lines === 1 ? "line" : "lines" }}, {{ graph.summary.merged }} merged, {{ graph.summary.dead }} {{ graph.summary.dead === 1 ? "dead end" : "dead ends" }} }
      </p>
      <h1 class="gtitle"><b>Map:</b> {{ g.task.split("\\n")[0] }}</h1>
      <pa-goal-tabs [app]="app" [goal]="g" />
      @if (error) { <p role="alert">{{ error }}</p> }
      @if (graph && shape && !narrow) {
        <div class="mapScroll">
          <svg class="smap" [attr.viewBox]="'0 0 ' + shape.width + ' ' + shape.height" [attr.width]="shape.width" [attr.height]="shape.height" role="group" [attr.aria-label]="'Map of the goal: ' + graph.summary.lines + ' lines'">
            @for (d of shape.drawn; track d.id) {
              <g class="mline" tabindex="0" role="button" [attr.aria-label]="aria(d.line)" [attr.aria-pressed]="d.id === sel" (click)="select(d.id)" (keydown)="lineKey($event, d.id)">
                <path [attr.d]="d.d" class="hit" />
                <path [attr.d]="d.d" [attr.stroke]="stroke(d)" [attr.stroke-width]="width(d)" fill="none" stroke-linejoin="round" stroke-linecap="round" />
                @if (d.dash) { <path [attr.d]="d.dash" [attr.stroke]="stroke(d)" stroke-width="3" stroke-dasharray="2 9" fill="none" stroke-linecap="round" /> }
                @if (d.line.kind !== "trunk") {
                  <text [attr.x]="d.label.x" [attr.y]="d.label.y" class="mn" [attr.fill]="d.id === sel ? 'var(--act)' : d.dead ? 'rgba(var(--ink),.64)' : 'var(--i2)'">{{ short(d.line.name, 28) }}</text>
                }
                @if (!d.line.git) {
                  <title>{{ d.line.name }} · no Git ref yet</title>
                }
              </g>
            }
            @for (p of shape.placed; track $index) {
              <g class="mst" [class.on]="p.s.line === sel" (click)="select(p.s.line)">
                <title>{{ p.s.title }} · {{ clock(p.s.t) }}</title>
                @switch (p.sym) {
                  @case ("proof") { <circle [attr.cx]="p.x" [attr.cy]="p.y" r="10" fill="var(--bg)" [attr.stroke]="p.s.line === sel ? 'var(--mk)' : 'var(--i1)'" stroke-width="3" /><path [attr.d]="'M' + (p.x - 4.5) + ' ' + p.y + ' l3 3.2 l5.5 -6.5'" stroke="var(--done)" stroke-width="2.2" fill="none" stroke-linecap="round" /> }
                  @case ("fail") { <circle [attr.cx]="p.x" [attr.cy]="p.y" r="12" [attr.fill]="p.s.line === sel ? 'var(--mk)' : 'var(--bg)'" [attr.stroke]="p.s.line === sel ? 'var(--mk)' : 'var(--i1)'" stroke-width="3" /><path [attr.d]="'M' + p.x + ' ' + (p.y - 5.5) + ' v5.5 M' + p.x + ' ' + (p.y + 4.5) + ' v.5'" [attr.stroke]="p.s.line === sel ? '#fff' : 'var(--i1)'" stroke-width="2.6" stroke-linecap="round" /> }
                  @case ("xfer") { <rect [attr.x]="p.x - 9" [attr.y]="p.y - 9" width="18" height="18" rx="9" fill="var(--bg)" stroke="var(--i1)" stroke-width="3" /> }
                  @case ("pause") { <circle [attr.cx]="p.x" [attr.cy]="p.y" r="10" fill="var(--bg)" stroke="var(--i1)" stroke-width="2" /><path [attr.d]="'M' + (p.x - 2.5) + ' ' + (p.y - 4) + ' v8 M' + (p.x + 2.5) + ' ' + (p.y - 4) + ' v8'" stroke="var(--i2)" stroke-width="2" /> }
                  @case ("end") { <path [attr.d]="'M' + p.x + ' ' + (p.y - 15) + ' v30'" [attr.stroke]="p.s.line === sel ? 'var(--mk)' : 'rgba(var(--ink),.32)'" stroke-width="7" stroke-linecap="round" /> }
                  @case ("land") { <circle [attr.cx]="p.x" [attr.cy]="p.y" r="14" fill="var(--bg)" stroke="var(--i1)" stroke-width="3" /><circle [attr.cx]="p.x" [attr.cy]="p.y" r="6" fill="none" stroke="var(--i1)" stroke-width="2" /> }
                  @case ("talk") { <path [attr.d]="'M' + (p.x - 7) + ' ' + (p.y - 26) + ' h14 a3 3 0 0 1 3 3 v7 a3 3 0 0 1 -3 3 h-8 l-5 4 v-4 h-1 a3 3 0 0 1 -3 -3 v-7 a3 3 0 0 1 3 -3 z'" fill="var(--raised)" stroke="var(--i2)" stroke-width="1.5" /> }
                  @case ("ask") { <circle [attr.cx]="p.x" [attr.cy]="p.y" r="8" fill="var(--mk)" stroke="var(--bg)" stroke-width="3" /> }
                  @case ("dot") { <circle [attr.cx]="p.x" [attr.cy]="p.y" r="5" fill="var(--bg)" /> }
                }
                @if (labelled(p.s) && p.sym !== "none" && p.s.kind !== "start") {
                  <text [attr.x]="p.x" [attr.y]="p.above ? p.y - 30 : p.y + 30" text-anchor="middle" class="ms" [attr.fill]="textFill(p.s.line)">{{ short(p.s.title, 19) }}</text>
                  <text [attr.x]="p.x" [attr.y]="p.above ? p.y - 16 : p.y + 44" text-anchor="middle" class="mt">{{ clock(p.s.t) }}</text>
                }
              </g>
            }
            @if (shape.land) {
              <g class="mst"><circle [attr.cx]="shape.land.x" [attr.cy]="shape.land.y" r="14" fill="var(--bg)" stroke="var(--i1)" stroke-width="3" /><circle [attr.cx]="shape.land.x" [attr.cy]="shape.land.y" r="6" fill="none" stroke="var(--i1)" stroke-width="2" />
              <text [attr.x]="shape.land.x" [attr.y]="shape.land.y + 30" text-anchor="middle" class="ms" fill="var(--i1)">Land</text>
              <text [attr.x]="shape.land.x" [attr.y]="shape.land.y + 44" text-anchor="middle" class="mt">not yet</text></g>
            }
          </svg>
        </div>
        <ul class="legend" aria-label="Legend">
          <li><svg width="16" height="16"><circle cx="8" cy="8" r="6" fill="none" stroke="var(--i2)" stroke-width="2" /></svg>check</li>
          <li><svg width="16" height="16"><circle cx="8" cy="8" r="3" fill="var(--i2)" /></svg>merge or decision</li>
          <li><svg width="22" height="16"><rect x="2" y="3" width="18" height="10" rx="5" fill="none" stroke="var(--i2)" stroke-width="2" /></svg>handed over</li>
          <li><svg width="10" height="16"><path d="M5 2 v12" stroke="var(--i3)" stroke-width="4" /></svg>dead end, kept</li>
          <li><svg width="22" height="16"><path d="M2 8 h18" stroke="var(--i2)" stroke-width="2" stroke-dasharray="2 4" /></svg>not yet</li>
        </ul>
      }
      @if (graph && rail && narrow) {
        <div class="vstrip" role="list" aria-label="Map, newest first">
          <svg class="vrail" [attr.width]="20 + rail.cols * 18" [attr.height]="rail.rows.length * 56" aria-hidden="true">
            @for (s of rail.segs; track s.line.id) {
              <path [attr.d]="stripPath(s)" [attr.stroke]="stripStroke(s.line)" [attr.stroke-width]="s.line.kind === 'trunk' ? 6 : 4" fill="none" stroke-linejoin="round" stroke-linecap="round" />
              @if (s.line.state === "dead") { <path [attr.d]="'M' + (3 + s.col * 18) + ' ' + (28 + s.to * 56) + ' h14'" [attr.stroke]="stripStroke(s.line)" stroke-width="5" stroke-linecap="round" /> }
            }
            @for (r of rail.rows; track $index) {
              @if (r.kind !== "fork" && r.kind !== "talk") {
                <circle [attr.cx]="10 + (rail.colOf.get(r.line) || 0) * 18" [attr.cy]="28 + $index * 56" r="6" fill="var(--bg)" [attr.stroke]="r.line === sel && r.line !== graph.lines[0]?.id ? 'var(--mk)' : 'var(--i1)'" stroke-width="2.5" />
              }
            }
          </svg>
          <div class="vrows">
            @for (r of rail.rows; track $index) {
              <button class="vrow" role="listitem" [class.on]="r.line === sel && r.line !== graph.lines[0]?.id" (click)="select(r.line)">
                <b>@if (r.kind === "talk") {<span aria-hidden="true">“ </span>}{{ r.title }}</b>
                <small>{{ clock(r.t) }} · {{ graph.lines[0]?.id === r.line ? "goal" : lineName(r.line) }}</small>
              </button>
            }
          </div>
        </div>
      }
    </div>
    <section class="gside" aria-label="Selected line">
      @if (line; as l) {
        <p class="lbl">Selected line</p>
        <h2 class="gline"><b>{{ l.kind === "trunk" ? "Goal" : l.name }}</b> · {{ stateWord(l) }}</h2>
        <p class="q3 small">
          @if (l.kind !== "trunk") { Forked from {{ parentName }} at {{ clock(l.start) }} · }
          @else { Started {{ day(l.start) }} {{ clock(l.start) }} · }
          {{ l.model }}
        </p>
        <p class="gitref small">
          @if (l.git) { Git: <code>{{ l.git.ref }}</code> at <code>{{ l.git.commit }}</code> }
          @else { No Git ref yet. This line shares the goal's working tree. }
        </p>
        <pa-approvals [app]="app" [quiet]="true" />
        <ul class="lstations">
          @for (s of stationsOf(l.id); track $index) {
            <li><span class="mono q3">{{ clock(s.t) }}</span> {{ s.title }}@if (s.result) { <small class="q3"> · {{ s.result }}</small> }</li>
          }
        </ul>
        @if (l.kind !== "trunk") {
          <button class="text" (click)="app.go('session', l.id)">Open its conversation</button>
        }
        @if (deadEnds.length) {
          <p class="lbl alsoLbl">Also on this map</p>
          @for (d of deadEnds; track d.id) {
            <button class="also" (click)="select(d.id)"><b>{{ d.name }} · dead end</b><small>dropped {{ clock(d.end) }}{{ d.git ? " · diff kept" : " · no ref kept" }}</small></button>
          }
        }
      }
    </section>
  </div>
  <div class="gtalk">
    <pa-talk [app]="app" [goal]="g" [lines]="graph?.lines || []" [line]="line" />
  </div>
}`,
})(PaMap);
