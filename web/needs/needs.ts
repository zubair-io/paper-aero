import { Component } from "@angular/core";
import { PaDecision } from "../ui/decision";
import { PaApprovals } from "./approvals";
/**
 * Needs you: one list of decision cards. Host commands first (they block a
 * running goal), then goals waiting for review, paused or blocked.
 */
export class PaNeeds {
  app: any;
  label(s) {
    return s.status === "review" ? "Ready for your review" : s.status === "paused" ? "Paused" : "Blocked";
  }
  verb(s) {
    return s.status === "review" ? "Review" : s.status === "paused" ? "Resume" : "Unblock";
  }
  why(s) {
    if (s.status === "review")
      return s.verification === "passed"
        ? "Its checks passed on this Mac. Read the proof, then accept or send it back."
        : "It stopped for review. Read what it did before accepting.";
    if (s.status === "paused") return "It used its time or step budget. Extend it or leave it stopped.";
    return s.error ? String(s.error).split("\n")[0] : "It cannot go on without you.";
  }
  project(s) {
    return this.app.data.projects.find((p) => p.id === s.project_id)?.name || "";
  }
}
Component({
  selector: "pa-needs",
  standalone: true,
  imports: [PaDecision, PaApprovals],
  inputs: ["app"],
  template: `<h1>Needs you</h1>
    <p class="q2">Everything waiting on you. One card each, the most urgent first.</p>
    <pa-approvals [app]="app" />
    @for (s of app.openGoals(); track s.id) {
      <pa-decision
        [label]="label(s)"
        [verb]="verb(s)"
        [object]="s.task.split('\\n')[0]"
        [why]="why(s)"
        primary="Open"
        [secondary]="app.isGoal(s) ? 'Map' : ''"
        [from]="project(s)"
        (act)="app.go('session', s.id)"
        (alt)="app.go('map', s.id)"
      />
    }`,
})(PaNeeds);
