import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import { ModelChoices, shortName } from '../core/models';
import { reason } from '../core/reason';
import type { Connection, ModelInfo } from '../core/types';
import { Close } from './close';

const PROVIDERS = [
  { name: 'Ollama', url: 'http://localhost:11434/v1', key: false },
  { name: 'OpenAI', url: 'https://api.openai.com/v1', key: true },
  { name: 'Anthropic', url: 'https://api.anthropic.com/v1', key: true },
  { name: 'Google', url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: true },
  { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', key: true },
  { name: 'Something else', url: '', key: true },
];
const RATINGS = [
  { value: 1, means: 'quick and cheap' },
  { value: 2, means: 'light work' },
  { value: 3, means: 'most work' },
  { value: 4, means: 'hard work' },
  { value: 5, means: 'the cleverest, costs the most' },
];

/** With less than this many tokens, a few pages of reading don't fit any more. */
const ROOMY = 16_000;

/** Which models you've connected, how clever each one is, and how much of each plan is left. */
@Component({
  selector: 'aero-models',
  imports: [Close, RouterLink],
  templateUrl: './models.html',
  styleUrl: './models.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ModelsPage {
  protected readonly models = inject(ModelChoices);
  protected readonly shortName = shortName;
  protected readonly places = inject(Places);
  protected readonly connectAt = this.places.host.connectAt;
  protected readonly providers = PROVIDERS;
  protected readonly ratings = RATINGS;
  protected readonly roomy = ROOMY;
  protected readonly provider = signal<(typeof PROVIDERS)[number] | null>(null);
  protected readonly unfolded = signal<ReadonlySet<string>>(new Set());
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);
  protected readonly connections = computed(() =>
    (this.models.all()?.connections ?? []).map((connection) => {
      const all = this.models.all()!.models.filter((model) => model.connection === connection.id);
      return {
        ...connection,
        inUse: all.filter(({ inUse }) => inUse),
        rest: all.filter(({ inUse }) => !inUse),
      };
    }),
  );

  constructor() {
    void this.act(() => this.models.load());
  }

  protected readonly defaultsTo = (role: 'chat' | 'worker', model: string) => () =>
    this.models.setDefault(role, model);
  protected readonly lookAgain = (id: string) => () => this.models.look(id);
  protected readonly disconnect = (id: string) => () => this.models.disconnect(id);

  protected plan({ tokenLimit, period, used, left }: Connection): string {
    if (left === 0) return 'Nothing left on this plan for now';
    if (!tokenLimit) return used ? `${short(used)} tokens used this month` : 'No limit set';
    const now = period === 'day' ? 'today' : `this ${period}`;
    return `${Math.round(left * 100)}% left ${now}, of ${short(tokenLimit)} tokens`;
  }

  protected wordsIn(tokens: number): string {
    return (Math.round((tokens * 0.75) / 500) * 500).toLocaleString();
  }

  /** Two plans at the same provider need telling apart. */
  protected freeName(provider: string): string {
    const taken = new Set(this.connections().map(({ name }) => name));
    const wanted = provider === 'Something else' ? '' : provider;
    if (!taken.has(wanted)) return wanted;
    const number = [2, 3, 4, 5, 6, 7, 8, 9].find((n) => !taken.has(`${wanted} ${n}`));
    return number ? `${wanted} ${number}` : wanted;
  }

  protected fold(id: string): void {
    this.unfolded.update(
      (set) => new Set(set.has(id) ? [...set].filter((other) => other !== id) : [...set, id]),
    );
  }

  protected rate(model: ModelInfo, rating: number): void {
    void this.act(() => this.models.change(model.id, { rating }));
  }

  protected use(model: ModelInfo, inUse: boolean): void {
    void this.act(() => this.models.change(model.id, { inUse }));
  }

  protected limit(connection: Connection, event: Event): void {
    const form = new FormData(event.target as HTMLFormElement);
    const slots = form.get('slots');
    const name = form.get('name');
    const period = String(form.get('period'));
    const tokenLimit = Math.round(Number(form.get('millions')) * 1_000_000) || null;
    void this.act(async () => {
      if (slots)
        await this.models.changeConnection(connection.id, {
          slots: Number(slots),
          ...(name ? { name: String(name) } : {}),
        });
      await this.models.setLimit(connection.id, tokenLimit, period);
    });
  }

  protected async connect(url: string, key: string, model: string, name: string): Promise<void> {
    await this.act(() => this.models.connect({ name, url, key, model }));
    if (!this.problem()) this.provider.set(null);
  }

  protected async act(change: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    try {
      await change();
      this.problem.set(null);
    } catch (error) {
      this.problem.set(reason(error, 'That didn’t work. Check the address and try once more.'));
    } finally {
      this.busy.set(false);
    }
  }
}

function short(tokens: number): string {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)} million`;
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)} thousand` : String(tokens);
}
