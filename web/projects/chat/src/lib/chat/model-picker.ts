import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import { ModelChoices } from '../core/models';

/** Who you're talking to, and the way to talk to someone else. */
@Component({
  selector: 'aero-model-picker',
  imports: [RouterLink],
  template: `@if (models.all(); as all) {
    @if (models.inUse().length > 1) {
      <label>
        <select #box aria-label="Model you talk to" (change)="pick(box.value)">
          @for (model of models.inUse(); track model.id) {
            <option [value]="model.id" [selected]="model.id === all.defaults.chat">{{ model.name }}</option>
          }
        </select>
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3 4.5 3 3 3-3" /></svg>
      </label>
    } @else {
      <a [routerLink]="places.to('models')">{{ models.inUse()[0]?.name ?? 'Connect a model' }}</a>
    }
    @if (problem()) {
      <span role="alert">That didn’t change. Try once more.</span>
    }
  }`,
  styles: `
    :host {
      display: flex;
      align-items: center;
      min-width: 0;
      font: var(--transit-label-font);
      color: var(--transit-ink-2);
    }
    label {
      position: relative;
      display: flex;
      align-items: center;
      min-width: 0;
      height: 44px;
    }
    select {
      min-width: 0;
      height: 100%;
      padding: 0 24px 0 0;
      border: 0;
      appearance: none;
      background: none;
      font: inherit;
      color: inherit;
      text-overflow: ellipsis;
      cursor: pointer;
      field-sizing: content;
    }
    option {
      background: var(--transit-float);
      color: var(--transit-ink-1);
    }
    select:hover,
    a:hover {
      color: var(--transit-ink-1);
    }
    svg {
      position: absolute;
      right: 4px;
      width: 12px;
      height: 12px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.5;
      pointer-events: none;
    }
    a {
      display: grid;
      align-items: center;
      height: 44px;
      color: inherit;
      text-decoration: none;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ModelPicker {
  protected readonly places = inject(Places);
  protected readonly models = inject(ModelChoices);
  protected readonly problem = signal(false);

  constructor() {
    void this.models.load().catch(() => undefined);
  }

  protected async pick(model: string): Promise<void> {
    this.problem.set(false);
    await this.models.setDefault('chat', model).catch(() => this.problem.set(true));
  }
}
