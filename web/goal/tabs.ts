import { Component } from "@angular/core";
/** Conversation · Map · Proof for one goal. */
export class PaGoalTabs {
  app: any;
  goal: any;
}
Component({
  selector: "pa-goal-tabs",
  standalone: true,
  inputs: ["app", "goal"],
  template: `<nav class="goalTabs" aria-label="Goal views">
    @for (t of [['session', 'Conversation'], ['map', 'Map'], ['proof', 'Proof']]; track t[0]) {
      <button [class.on]="app.page === t[0]" [attr.aria-current]="app.page === t[0] ? 'page' : null" (click)="app.go(t[0], goal.id)">{{ t[1] }}</button>
    }
  </nav>`,
})(PaGoalTabs);
