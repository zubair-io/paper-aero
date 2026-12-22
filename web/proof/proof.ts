import { Component } from "@angular/core";
import { PaDecision } from "../ui/decision";
import { PaGoalTabs } from "../goal/tabs";
import { PaTalk } from "../talk/talk";
import { GraphView } from "../map/map";
import { clock } from "../map/layout";

/**
 * Proof sheet: checks × platforms. Rows are the goal's stages with the newest
 * host-run check for each, plus the visual check. Columns are the platforms
 * Paper Aero can prove on today: this Mac (the check command), a desktop
 * render at 1280 and a phone render at 393.
 */
export class PaProof extends GraphView {
  shots: Record<string, string> = {};
  shotError = "";
  clock = clock;
  loaded() {
    const v = this.graph?.visual;
    if (!v) return;
    for (const size of ["desktop", "phone"])
      if (v[size] && !this.shots[size])
        this.app
          .api("visualShot", { id: this.goal.id, project: this.goal.project_id, size })
          .then((src) => {
            this.shots[size] = src;
            this.cd.markForCheck();
          })
          .catch((e) => (this.shotError = e.message));
  }
  /** What Land would send, once asked for; and its result. */
  landing: any = null;
  landed: any = null;
  landBusy = false;
  get landStation() {
    return this.graph?.stations.find((s: any) => s.kind === "land") || null;
  }
  get canLand() {
    return this.goal?.status === "completed" && !!this.graph?.proof.length && !this.landStation && !this.landed;
  }
  landStep(op: "landPreview" | "landGoal") {
    const g = this.goal;
    if (!g || this.landBusy || this.app.phone) return;
    this.landBusy = true;
    this.error = "";
    this.app
      .api(op, { id: g.id, project: g.project_id, digest: this.landing?.digest })
      .then((r) => {
        if (r?.landed) {
          this.landed = r.landed;
          this.landing = null;
          this.load();
        } else this.landing = r;
      })
      .catch((e) => (this.error = e.message))
      .finally(() => {
        this.landBusy = false;
        this.cd.markForCheck();
      });
  }
  get passed() {
    return (this.graph?.proof || []).filter((p) => p.result === "passed").length;
  }
  word(r: string) {
    return { passed: "passed", failed: "failed", invalidated: "stale", expired: "stale", "not run": "not run", finding: "finding" }[r] || r;
  }
  glyph(r: string) {
    return r === "passed" ? "done" : r === "failed" ? "fail" : r === "not run" ? "wait" : "stop";
  }
}
Component({
  selector: "pa-proof",
  standalone: true,
  imports: [PaDecision, PaGoalTabs, PaTalk],
  inputs: ["app"],
  template: `@if (goal; as g) {
  <div class="gpage">
    <div class="gmain wide">
      <p class="lbl">{{ project() }} · every cell comes from a check this Mac ran</p>
      <h1 class="gtitle"><b>Proof:</b> {{ g.task.split("\\n")[0] }}</h1>
      <pa-goal-tabs [app]="app" [goal]="g" />
      @if (g.status === "review" && graph) {
        <pa-decision
          [focus]="true"
          [label]="passed + ' of ' + graph.proof.length + ' proven · ready for your review'"
          verb="Accept"
          object="this goal"
          why="Accepting marks the goal done. It does not merge or push anything."
          [primary]="app.phone ? '' : 'Accept completed goal'"
          [secondary]="app.phone ? '' : 'Open the conversation'"
          [from]="app.phone ? 'Answer on your Mac.' : ''"
          (act)="app.acceptGoal(g.id)"
          (alt)="app.go('session', g.id)"
        />
      }
      @if (canLand && !landing) {
        <pa-decision
          [focus]="true"
          [label]="'Accepted · ' + passed + ' of ' + graph!.proof.length + ' proven'"
          verb="Land"
          object="this goal"
          why="Opens a pull request into the repository's default branch with everything this goal changed. The repository's own rules decide when it merges. Paper Aero never pushes to that branch."
          [primary]="app.phone ? '' : (landBusy ? 'Checking…' : 'Show what lands')"
          [from]="app.phone ? 'Land on your Mac.' : ''"
          [disabled]="landBusy"
          (act)="landStep('landPreview')"
        />
      }
      @if (landing) {
        <pa-decision
          [focus]="true"
          [label]="landing.files.length + ' files → ' + landing.repo + ' · ' + landing.base"
          verb="Open pull request"
          [object]="landing.branch"
          why="Sends these files to GitHub as one commit on a new branch, then opens a pull request into the default branch. Nothing is merged."
          [primary]="landBusy ? 'Opening…' : 'Open pull request'"
          secondary="Not now"
          [disabled]="landBusy"
          (act)="landStep('landGoal')"
          (alt)="landing = null"
        />
        <ul class="landFiles" aria-label="Files that land">
          @for (f of landing.files; track f.path) {
            <li [class.gone]="f.change === 'deleted'"><code>{{ f.path }}</code>@if (f.change === "deleted") { <small>deleted</small> }</li>
          }
        </ul>
      }
      @if (landStation || landed; as l) {
        <p class="landed"><i class="g g-done" aria-hidden="true">✓</i>{{ landStation?.title || "Landed" }}
          @if (landStation?.detail || landed?.pr_url; as url) { · <a [href]="url" target="_blank" rel="noopener">{{ url }}</a> }</p>
      }
      @if (error) { <p role="alert">{{ error }}</p> }
      @if (graph) {
        <div class="psheet" role="table" aria-label="Proof sheet">
          <div class="pr ph" role="row">
            <span role="columnheader">Check</span>
            <span role="columnheader">This Mac<small>check command</small></span>
            <span role="columnheader">Desktop<small>1280 × 800</small></span>
            <span role="columnheader">Phone<small>393 × 852</small></span>
          </div>
          @for (p of graph.proof; track p.stage) {
            <div class="pr" role="row">
              <span role="rowheader"><small class="mono q3">{{ p.stage + 1 }}</small>{{ p.title }}</span>
              <span role="cell" class="pc" [class.bad]="p.result === 'failed'">
                <span class="state"><i class="g g-{{ glyph(p.result) }}" aria-hidden="true">{{ glyph(p.result) === "done" ? "✓" : glyph(p.result) === "fail" ? "⚠" : glyph(p.result) === "stop" ? "⏸︎" : "" }}</i>{{ word(p.result) }}</span>
                @if (p.check) { <code>{{ p.check }}</code> }
                @if (p.t) { <small class="q3">{{ clock(p.t) }}</small> }
              </span>
              <span role="cell" class="pc na">not part of this check</span>
              <span role="cell" class="pc na">not part of this check</span>
            </div>
          } @empty {
            <p class="q3">This goal has no saved stages, so there is nothing to prove yet.</p>
          }
          @if (graph.visual) {
            <div class="pr" role="row">
              <span role="rowheader"><small class="mono q3">V</small>Looks right · {{ graph.visual.summary || "visual check" }}</span>
              <span role="cell" class="pc">
                <span class="state"><i class="g g-{{ graph.visual.passed ? 'done' : 'fail' }}" aria-hidden="true">{{ graph.visual.passed ? "✓" : "⚠" }}</i>{{ graph.visual.passed ? "passed" : "failed" }}</span>
              </span>
              @for (size of ["desktop", "phone"]; track size) {
                <span role="cell" class="pc shot">
                  @if (shots[size]) { <img [src]="shots[size]" [alt]="size + ' render'" /> } @else { <small class="q3">no {{ size }} render</small> }
                </span>
              }
            </div>
          }
        </div>
        @if (shotError) { <p class="q3 small">{{ shotError }}</p> }
      }
    </div>
  </div>
  <div class="gtalk">
    <pa-talk [app]="app" [goal]="g" [lines]="graph?.lines || []" [line]="null" />
  </div>
}`,
})(PaProof);
