import { Component, EventEmitter } from "@angular/core";
import { NgIf } from "@angular/common";
/**
 * The one decision card: a label, a "Verb: object" title, one line of why,
 * one filled button and one text button. Extra detail goes in ng-content.
 */
export class PaDecision {
  label = "";
  verb = "";
  object = "";
  why = "";
  primary = "";
  secondary = "";
  focus = false;
  small = false;
  disabled = false;
  from = "";
  act = new EventEmitter<void>();
  alt = new EventEmitter<void>();
}
Component({
  selector: "pa-decision",
  standalone: true,
  imports: [NgIf],
  inputs: ["label", "verb", "object", "why", "primary", "secondary", "focus", "small", "disabled", "from"],
  outputs: ["act", "alt"],
  host: { class: "dc", "[class.focus]": "focus", "[class.sm]": "small", role: "group", "[attr.aria-label]": "verb + ': ' + object" },
  template: `<div class="lb">
      <i *ngIf="focus" class="g g-ask" aria-hidden="true"></i>{{ label }}
    </div>
    <h3 class="vt"><b>{{ verb }}:</b> {{ object }}</h3>
    <p class="why" *ngIf="why">{{ why }}</p>
    <ng-content />
    <div class="acts" *ngIf="primary || secondary">
      <button *ngIf="primary" class="primary" [disabled]="disabled" (click)="act.emit()">{{ primary }}</button>
      <button *ngIf="secondary" class="text" [disabled]="disabled" (click)="alt.emit()">{{ secondary }}</button>
    </div>
    <p class="from" *ngIf="from">{{ from }}</p>`,
})(PaDecision);
