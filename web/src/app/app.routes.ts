import type { Routes } from '@angular/router';
import { ChatPage } from './chat/chat-page';

export const routes: Routes = [
  {
    path: '',
    component: ChatPage,
    children: [
      { path: 'search', loadComponent: () => import('./overlays/search').then((m) => m.Search) },
      {
        path: 'document/:id',
        loadComponent: () => import('./overlays/document').then((m) => m.DocumentView),
      },
      { path: 'photo/:id', loadComponent: () => import('./overlays/photo').then((m) => m.PhotoView) },
      { path: 'devices', loadComponent: () => import('./overlays/devices').then((m) => m.Devices) },
    ],
  },
  { path: '**', redirectTo: '' },
];
