import type { Routes } from '@angular/router';
import { PaperAero } from 'paper-aero-chat';

export const routes: Routes = [
  { path: 'devices', loadComponent: () => import('./devices').then((m) => m.Devices) },
  { path: '**', component: PaperAero },
];
