import type { Routes } from '@angular/router';
import { PaperAero } from 'paper-aero-chat';

export const routes: Routes = [
  { path: 'devices', loadComponent: () => import('./devices').then((m) => m.Devices) },
  { path: 'connect', loadComponent: () => import('./connect/connect').then((m) => m.Connect) },
  { path: '**', component: PaperAero },
];
