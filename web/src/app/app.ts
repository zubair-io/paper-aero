import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { Session } from './core/session';
import { SignIn } from './sign-in/sign-in';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, SignIn],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly session = inject(Session);

  constructor() {
    void this.session.check();
  }
}
