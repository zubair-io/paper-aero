import { Component } from "@angular/core";
import { PaDecision } from "../ui/decision";
import template from "./approvals.html";
/** Pending host commands, one decision card each. The phone sees them read-only. */
export class PaApprovals {
  app: any;
}
Component({
  selector: "pa-approvals",
  standalone: true,
  imports: [PaDecision],
  inputs: ["app"],
  template,
})(PaApprovals);
