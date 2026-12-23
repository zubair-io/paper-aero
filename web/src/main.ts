import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { appConfig } from './app/app.config';

const light = matchMedia('(prefers-color-scheme: light)');
const followSystem = () =>
  (document.documentElement.dataset['transitTheme'] = light.matches ? 'light' : 'dark');
light.addEventListener('change', followSystem);
followSystem();

bootstrapApplication(App, appConfig).catch((error) => console.error(error));
