import { asInFront } from './card.ts';
import { safeTimeZone } from './context.ts';
import type { Desk, Period } from './desk.ts';
import { MAX_FILE_BYTES, UnreadableFile, type FileStore } from './files.ts';
import type { Chat, Update } from './chat.ts';
import type { Finder } from './finder.ts';
import { ModelError } from './model.ts';
import type { OtherHarness } from './harness.ts';
import { ComputerProblem, type Computers, type Order } from './computers.ts';
import type { Connected } from './connected.ts';
import type { Laters } from './later.ts';
import { inMind } from './mind.ts';
import type { News } from './news.ts';
import type { Notes } from './notes.ts';
import type { Notices } from './notices.ts';
import { ControlProblem, type Control } from './control.ts';
import { isRule, PluginProblem, type Plugins } from './plugins.ts';
import { FolderProblem } from './folders.ts';
import { ProjectProblem, type Projects } from './projects.ts';
import { isRole, type Role } from './roles.ts';
import { MAIN, MissingFile, type Store } from './store.ts';
import type { Capability } from './capability.ts';
import { picturesUnder, type Pictures } from './pictures.ts';
import type { VoiceModels } from './voice-models.ts';
import type { Workers } from './workers.ts';

const PAGE = 100;
const MAX_TEXT = 200_000;
const PICTURES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
/** A change to a project is shown in full. */
const MOST_ANSWER = 20_000_000;
const WRITING_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Who is asking. The app around Paper Aero has already checked that they're the owner of this home. */
export interface Device {
  id: string;
  /** Whether this device may add or change connections to models. */
  mayConnect: boolean;
  /** Whether it may connect plug-ins, which can be anywhere the server can reach. Left out, it goes with mayConnect. */
  mayPlugIn?: boolean;
  /** Whether it may say yes to a computer that asks to be used. Left out, it goes with mayPlugIn. */
  mayLetIn?: boolean;
  /** Whether the person picks folders of this computer on it, so any of them can be a project where the app around this allows that. */
  mayPick?: boolean;
  /**
   * For a key that only lends a computer: it offers folders and does work there, and gets nothing else.
   * With 'in' the person said yes to that computer when the key was made, with 'asking' it waits for a yes.
   */
  lends?: 'asking' | 'in';
}

const mayPlugIn = (device: Device): boolean => device.mayPlugIn ?? device.mayConnect;

/** Whether the owner just showed that they're there, for this very approval. `proof` is what the app around Paper Aero had its page send. */
const MOST_HITS = 40;
const MOST_NEAR = 8;

export type Confirm = (proof: unknown, approval: string) => Promise<boolean>;

export interface Parts {
  store: Store;
  chat: Chat;
  files: FileStore;
  desk: Desk;
  notes: Notes;
  finder: Finder;
  workers: Workers;
  laters: Laters;
  plugins: Plugins;
  projects: Projects;
  computers: Computers;
  connected: Connected;
  harnesses: OtherHarness[];
  /** Whether workers can make plug-ins here. */
  makesPlugins: boolean;
  control: Control | null;
  voiceModels: VoiceModels;
  confirm?: Confirm | undefined;
  notices: Notices;
  news: News;
  pictures: Pictures;
  able: () => Capability[];
  announce: (update: Update) => void;
  listen: (listener: (update: Update) => void) => () => void;
}

class Bad extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface Handler {
  /** Answers one request. `path` is what comes after the address Paper Aero is mounted at. */
  handle(request: Request, path: string, device: Device): Promise<Response>;
  /** For a device that was removed or signed out: cuts it off at once, and takes it off the computers work is done on. */
  disconnect(device: string): void;
}

export function createHandler({ store, chat, files, desk, notes, finder, workers, laters, plugins, projects, computers, connected, harnesses, makesPlugins, voiceModels, confirm, notices, news, pictures, able, control, announce, listen }: Parts): Handler {
  const streams = new Map<string, Set<() => void>>();
  return {
    disconnect(device) {
      computers.left(device);
      streams.get(device)?.forEach((close) => close());
    },
    async handle(request, path, device) {
      const key = `${request.method} ${path}`;
      try {
        if (device.lends && !/^\/computers\/me(\/|$)/.test(path)) throw new Bad('This key is only for lending a computer.', 403);
        const response = await route(request, new URL(request.url), key, device);
        response.headers.set('cache-control', response.headers.get('cache-control') ?? 'no-store');
        response.headers.set('x-content-type-options', 'nosniff');
        return response;
      } catch (error) {
        if (error instanceof Bad) return Response.json({ error: error.message }, { status: error.status });
        if (error instanceof MissingFile) return Response.json({ error: error.message, file: error.file }, { status: 409 });
        if (error instanceof UnreadableFile) return Response.json({ error: error.message }, { status: 415 });
        if (error instanceof PluginProblem || error instanceof ControlProblem || error instanceof ProjectProblem || error instanceof FolderProblem || error instanceof ComputerProblem) return Response.json({ error: error.message }, { status: 422 });
        if (error instanceof ModelError) return Response.json({ error: error.message }, { status: 502 });
        console.error(`${key} failed:`, error);
        return Response.json({ error: 'Something went wrong on the server.' }, { status: 500 });
      }
    },
  };

  async function route(request: Request, url: URL, key: string, device: Device): Promise<Response> {
    if (key === 'GET /open') {
      const place = somewhere(url.searchParams.get('place'));
      const messages = chat.live(store.latest(PAGE, place));
      return Response.json({
        rev: store.rev,
        messages,
        more: messages.length === PAGE,
        draft: store.draft(place),
        workers: workers.all().map((worker) => workers.withLive(worker)),
        unanswered: chat.unanswered.all(),
      });
    }
    if (key === 'GET /messages') {
      const place = somewhere(url.searchParams.get('place'));
      const before = wholeNumber(url, 'before');
      if (url.searchParams.has('from')) {
        const messages = chat.live(store.between(wholeNumber(url, 'from'), before, place));
        const earlier = messages[0] ? store.before(messages[0].ord, PAGE, place) : [];
        return Response.json({ messages: [...chat.live(earlier), ...messages], more: earlier.length === PAGE });
      }
      const messages = chat.live(store.before(before, PAGE, place));
      return Response.json({ messages, more: messages.length === PAGE });
    }
    if (key === 'GET /updates') return updates(request, wholeNumber(url, 'after'), device);
    if (key === 'POST /messages') {
      const body = await json(request);
      const id = identifier(body['id']);
      const text = words(body['text']);
      const attached = identifiers(body['files']);
      const inFront = asInFront(body['inFront']);
      if (!text.trim() && !attached.length) throw new Bad("There's nothing in that message.");
      const answers = body['answers'] === undefined ? null : identifier(body['answers']);
      // Sent once more after it got through, it's the same message still.
      if (answers && !store.message(id) && (somewhere(body['place']) !== MAIN || !chat.unanswered.isOpen(answers))) {
        throw new Bad('That question was answered already.', 409);
      }
      // Whoever is writing here sees what comes, also from an app that doesn't say it's in front.
      notices.looks(device.id, [somewhere(body['place'])], WRITING_MS);
      const message = chat.say({
        id,
        place: somewhere(body['place']),
        text,
        files: attached,
        tz: safeTimeZone(body['tz']),
        spoken: body['spoken'] === true,
        ...(answers ? { answers } : {}),
        ...(inFront ? { inFront } : {}),
        ...(body['heard'] === undefined ? {} : { heard: heardOf(body['heard']) }),
      }, mayPlugIn(device));
      return Response.json(message, { status: 201 });
    }
    const action = /^POST \/messages\/([^/]+)\/(stop|again)$/.exec(key);
    if (action) {
      const id = identifier(action[1]);
      if (action[2] === 'stop') chat.stop(id);
      else if (!chat.again(id, safeTimeZone((await json(request))['tz']))) throw new Bad("That one can't be tried again.", 409);
      return nothing();
    }
    if (key === 'PUT /draft') {
      const body = await json(request);
      const draft = store.saveDraft(words(body['text']), identifiers(body['files']), somewhere(body['place']));
      announce({ type: 'draft', draft, device: typeof body['from'] === 'string' ? body['from'] : device.id });
      return Response.json({ rev: draft.rev });
    }
    const dropped = /^POST \/unanswered\/([^/]+)\/drop$/.exec(key);
    if (dropped) {
      if (!chat.unanswered.settle(identifier(dropped[1]), 'dropped')) throw new Bad('That question was answered already.', 409);
      return nothing();
    }
    if (key === 'GET /mind') return Response.json(inMind(store, notes));
    if (key === 'GET /search') {
      const words = url.searchParams.get('words') ?? '';
      const asked = await finder.understand(words);
      const hits = finder.search(words, MOST_HITS);
      return Response.json({ hits, near: finder.near(asked, MOST_NEAR, hits) });
    }

    const file = /^(GET|PUT) \/files\/([^/]+)(\/text)?$/.exec(key);
    if (file) {
      const id = identifier(file[2]);
      if (file[1] === 'PUT' && !file[3]) return addFile(request, url, id);
      if (file[1] === 'GET') return file[3] ? fileText(id) : photo(id);
    }
    const picture = /^GET \/pictures\/([^/]+)$/.exec(key);
    if (picture) return theirPicture(request, url, identifier(picture[1]));
    const under = /^GET \/messages\/([^/]+)\/pictures$/.exec(key);
    if (under) return Response.json({ pictures: picturesUnder(store.db, identifier(under[1])) });
    const voiceFile = /^GET \/voice\/models\/(.+)$/.exec(key);
    if (voiceFile) return speechModel(voiceFile[1]!, request.headers.get('range'));
    if (/^\w+ \/notes/.test(key)) return aboutNotes(request, key);
    if (/^\w+ \/workers/.test(key)) return aboutWorkers(request, key, device);
    if (/^\w+ \/(models|connections|defaults)/.test(key)) return aboutModels(request, key, device);
    if (/^\w+ \/plugins/.test(key)) return aboutPlugins(request, url, key, device);
    if (/^\w+ \/(notices|looking)$/.test(key)) return aboutNotices(request, key, device);
    if (/^\w+ \/laters/.test(key)) return aboutLaters(key);
    if (/^\w+ \/computers\/me\b/.test(key)) return thisComputer(request, url, key, device);
    if (/^\w+ \/(connected|projects|everywhere|computers)/.test(key)) return aboutConnected(request, key, device);
    throw new Bad('There is nothing here.', 404);
  }

  async function aboutNotices(request: Request, key: string, device: Device): Promise<Response> {
    if (key === 'PUT /looking') {
      const { window, yes, places = [] } = await json(request);
      if (typeof yes !== 'boolean' || !Array.isArray(places) || places.length > 2) throw new Bad("That request didn't make sense.");
      notices.looks(`${device.id} ${identifier(window)}`, yes ? places.map(somewhere) : null);
      return nothing();
    }
    if (key === 'PUT /notices') {
      const { speaksUp, notify, details, quiet } = { ...notices.settings(), ...(await json(request)) };
      const changed = notices.change({ speaksUp, notify, details, quiet });
      if (!changed) throw new Bad("That request didn't make sense.");
      if (!changed.speaksUp) news.forget();
      else news.resume();
    } else if (key !== 'GET /notices') throw new Bad('There is nothing here.', 404);
    return Response.json({ ...notices.settings(), canNotify: notices.canNotify, hasNews: news.hasSome });
  }

  function aboutLaters(key: string): Response {
    const one = /^DELETE \/laters\/(\d+)$/.exec(key);
    if (!one && key !== 'GET /laters') throw new Bad('There is nothing here.', 404);
    if (one && laters.cancel(Number(one[1]))) announce({ type: 'laters' });
    return Response.json({ laters: laters.all().map(({ number, kind, what, repeat, due }) => ({ number, kind, what, repeat, due })) });
  }

  async function aboutConnected(request: Request, key: string, device: Device): Promise<Response> {
    const mayAdd = mayPlugIn(device);
    const mayLetIn = mayAdd && (device.mayLetIn ?? true);
    const answer = () => Response.json(connected.all(mayAdd, mayLetIn));
    if (key === 'GET /connected') return answer();
    if (!mayAdd) throw new Bad('Connections are looked after in the settings of the app around this one.', 403);
    if (key === 'GET /projects/found') return Response.json({ within: projects.mayLook, picked: projects.arePicked, found: projects.found() });
    const removal = /^DELETE \/projects\/([^/]+)\/places\/([^/]+)$/.exec(key);
    const picked = /^PUT \/projects\/([^/]+)\/(harness|minutes|packages|role|check)$/.exec(key);
    const general = /^PUT \/everywhere\/(harness|minutes|role)$/.exec(key);
    const computer = /^(POST|DELETE) \/computers\/([^/]+)(\/let-in)?$/.exec(key);
    const checked = /^GET \/projects\/([^/]+)\/check$/.exec(key);
    if (checked) return Response.json(await projects.check(identifier(checked[1])));
    if (key === 'POST /projects/look') {
      const { folder, bring } = await json(request);
      return Response.json(await projects.look(words(folder), asPaths(bring), device.mayPick));
    }
    if (key === 'POST /projects') {
      const { folder, bring } = await json(request);
      await projects.add(words(folder), asPaths(bring), device.mayPick);
    }
    else if (picked?.[2] === 'packages') projects.share(identifier(picked[1]), (await json(request))['packages'] === true);
    else if (picked?.[2] === 'check') {
      const { command } = await json(request);
      projects.checkWith(identifier(picked[1]), command === null ? null : words(command));
    } else if ((picked?.[2] ?? general?.[1]) === 'role') {
      const role = asPickedRole(await json(request));
      workers.changeRoles(() => projects.hold(picked ? identifier(picked[1]) : null, role));
    } else if (picked || general) {
      const id = picked ? identifier(picked[1]) : null;
      const { harness, minutes } = await json(request);
      if ((picked?.[2] ?? general?.[1]) === 'minutes') {
        if (minutes === undefined) throw new Bad("That request didn't make sense.");
        projects.allow(id, minutes === null ? null : Number(minutes));
      } else {
        const wanted = harness === null ? null : words(harness);
        if (wanted && !harnesses.some(({ id, why }) => id === wanted && !why)) throw new Bad('That can’t be used here.');
        projects.use(id, wanted);
      }
    } else if (removal) projects.remove(identifier(removal[1]), removal[2]!);
    else if (computer) {
      const id = identifier(computer[2]);
      if (computer[1] === 'POST' && computer[3]) {
        if (!mayLetIn) throw new Bad('Say yes to a computer when you connect it, on the page it opens.', 403);
        computers.letIn(id);
      } else if (computer[1] === 'DELETE' && !computer[3]) computers.takeOff(id);
      else throw new Bad('There is nothing here.', 404);
      return answer();
    } else throw new Bad('There is nothing here.', 404);
    announce({ type: 'connected' });
    return answer();
  }

  /** For the program on another computer that lends its folders to this home. */
  async function thisComputer(request: Request, url: URL, key: string, device: Device): Promise<Response> {
    if (key === 'PUT /computers/me') return Response.json(computers.offer(device.id, await json(request), device.lends === 'in'));
    if (key === 'GET /computers/me/work') {
      const doing = (url.searchParams.get('doing') ?? '').split(',').filter(Boolean);
      return stream<Order>(request, device, (send) => computers.connect(device.id, doing, send));
    }
    const done = /^PUT \/computers\/me\/work\/([^/]+)$/.exec(key);
    if (!done) throw new Bad('There is nothing here.', 404);
    if (!computers.answer(device.id, identifier(done[1]), await json(request, MOST_ANSWER))) throw new Bad('Nobody is waiting for that.', 404);
    return nothing();
  }

  async function aboutPlugins(request: Request, url: URL, key: string, device: Device): Promise<Response> {
    const project = url.searchParams.has('project') ? identifier(url.searchParams.get('project')) : null;
    if (project && !projects.has(project)) throw new Bad('That project isn’t there any more.', 404);
    const may = mayPlugIn(device);
    const answer = (signIn: string | null = null) =>
      Response.json({
        signIn,
        project,
        projects: projects.names(),
        plugins: plugins.all(project).map((plugin) => ({ ...plugin, url: may ? plugin.url : '' })),
        tasks: plugins.tasks(project, may),
        mayConnect: may,
        makes: makesPlugins,
        // Only for work on everything, because an app isn't part of a project.
        control: may && !project ? (control?.now() ?? null) : null,
        programs: may ? plugins.toConnect() : [],
      });
    if (key === 'GET /plugins') return answer();
    if (!may) throw new Bad('Plug-ins are looked after in the settings of the app around this one.', 403);
    if (key === 'POST /plugins') {
      const body = await json(request);
      if (body['program'] !== undefined) {
        await plugins.addProgram(words(body['program']));
        return answer();
      }
      if (body['tasks'] !== undefined) {
        await plugins.addTasks({ kind: words(body['tasks']), url: address(body['url']), key: words(body['key'] ?? '').trim() });
        return answer();
      }
      const plugin = { name: line(body['name']).slice(0, 40), about: about(body['about']), url: address(body['url']), key: words(body['key'] ?? '').trim() || null };
      return answer(await plugins.connect(plugin, body['back'] === undefined ? null : wayBack(body['back'], request)));
    }
    if (key === 'POST /plugins/signed-in') {
      const body = await json(request);
      const said = (name: string) => (typeof body[name] === 'string' ? body[name] : null);
      await plugins.signedIn({ state: words(body['state']), code: said('code'), iss: said('iss'), error: said('error'), says: said('says') });
      return answer();
    }
    if (key === 'PUT /plugins/control' && control) {
      const { app, on } = await json(request);
      if (typeof on !== 'boolean') throw new Bad("That request didn't make sense.");
      control.pick(words(app), on);
      return answer();
    }
    if (key === 'PUT /plugins/tasks') {
      const { plugin, url: link } = await json(request);
      await plugins.keepTasksIn(plugin === null ? null : identifier(plugin), link === undefined || link === null ? null : address(link), project);
      return answer();
    }
    const one = /^(GET|PATCH|DELETE|POST|PUT) \/plugins\/([^/]+)(\/look|\/rule|\/on|\/sign-in|\/key|\/version|\/code)?$/.exec(key);
    if (!one) throw new Bad('There is nothing here.', 404);
    const id = identifier(one[2]);
    const how = `${one[1]}${one[3] ?? ''}`;
    if (how === 'GET/code') return Response.json({ code: plugins.codeOf(id, Number(url.searchParams.get('version'))) });
    if (how === 'DELETE') plugins.remove(id);
    else if (how === 'PUT/key') await plugins.setKey(id, words((await json(request))['key']).trim());
    else if (how === 'PUT/version') plugins.useVersion(id, Number((await json(request))['version']));
    else if (how === 'POST/look') await plugins.look(id);
    else if (how === 'POST/sign-in') return answer(await plugins.signInAgain(id, wayBack((await json(request))['back'], request)));
    else if (how === 'PATCH') {
      const body = await json(request);
      plugins.change(id, { ...(body['name'] === undefined ? {} : { name: line(body['name']).slice(0, 40) }), ...(body['about'] === undefined ? {} : { about: about(body['about']) }) });
    } else if (how === 'PUT/rule') {
      const { tool, rule } = await json(request);
      if (typeof tool !== 'string' || !(isRule(rule) || (rule === null && project))) throw new Bad("That request didn't make sense.");
      plugins.setRule(id, tool, rule, project);
    } else if (how === 'PUT/on') {
      const { on } = await json(request);
      if (typeof on !== 'boolean' && !(on === null && project)) throw new Bad("That request didn't make sense.");
      plugins.switch(id, on, project);
    } else throw new Bad('There is nothing here.', 404);
    return answer();
  }

  async function speechModel(path: string, range: string | null): Promise<Response> {
    try {
      const response = await voiceModels.file(path, range);
      if (!response) throw new Bad('There is nothing here.', 404);
      return response;
    } catch (error) {
      if (error instanceof Bad) throw error;
      console.error(`Fetching the speech model file ${path} failed:`, error);
      throw new Bad("The speech models couldn't be fetched. Try again in a moment.", 502);
    }
  }

  async function aboutNotes(request: Request, key: string): Promise<Response> {
    if (key === 'GET /notes') return Response.json({ notes: notes.current() });
    const aside = /^PUT \/notes\/([^/]+)\/aside$/.exec(key);
    if (aside) {
      const { aside: on } = await json(request);
      if (typeof on !== 'boolean') throw new Bad("That request didn't make sense.");
      if (!notes.setAside(identifier(aside[1]), on)) throw new Bad('That note has changed or is gone.', 409);
      return Response.json(inMind(store, notes));
    }
    const one = /^(PUT|DELETE) \/notes\/([^/]+)$/.exec(key);
    if (!one) throw new Bad('There is nothing here.', 404);
    const id = identifier(one[2]);
    const text = one[1] === 'PUT' ? words((await json(request))['text']).trim() : '';
    if (one[1] === 'PUT' && !text) throw new Bad('A note needs some words. To remove it, forget it.');
    const known = one[1] === 'PUT' ? notes.edit(id, text) !== null : notes.forget(id);
    if (!known) throw new Bad('That note has changed or is gone.', 409);
    return Response.json({ notes: notes.current() });
  }

  async function aboutWorkers(request: Request, key: string, device: Device): Promise<Response> {
    const asked = /^(GET|POST) \/workers\/([^/]+)\/approvals\/([^/]+)$/.exec(key);
    if (asked) {
      const [worker, approval] = [identifier(asked[2]), identifier(asked[3])];
      const gone = new Bad('That question has changed or was answered already.', 409);
      if (asked[1] === 'GET') {
        const detail = workers.detailOf(worker, approval);
        if (detail === null) throw gone;
        return Response.json({ detail });
      }
      const { yes, proof } = await json(request);
      if (typeof yes !== 'boolean') throw new Bad("That request didn't make sense.");
      if (yes && !mayPlugIn(device) && workers.addsPlugin(worker, approval)) throw new Bad('This device may not add plug-ins or new apps. Say yes to it on another one.', 403);
      const asks = yes && workers.get(worker)?.approval;
      const confirmed = asks && asks.id === approval && asks.confirm && confirm ? proof !== undefined && (await confirm(proof, approval)) : false;
      if (asks && asks.id === approval && asks.confirm && !confirmed) throw new Bad('Confirm that it’s you to say yes to this.', 403);
      if (!workers.decide(worker, approval, yes, confirmed)) throw gone;
      return nothing();
    }
    const one = /^(POST|PUT) \/workers\/([^/]+)\/(stop|again|model|role|reviewed)$/.exec(key);
    if (!one) throw new Bad('There is nothing here.', 404);
    const id = identifier(one[2]);
    const done =
      one[3] === 'stop'
        ? workers.stop(id)
        : one[3] === 'again'
          ? workers.again(id)
          : one[3] === 'reviewed'
            ? workers.reviewed(id)
          : one[3] === 'role'
            ? workers.hold(id, asPickedRole(await json(request)))
            : workers.chooseModel(id, identifier((await json(request))['model']));
    if (!done) throw new Bad("That worker can't do that right now.", 409);
    return nothing();
  }

  async function aboutModels(request: Request, key: string, device: Device): Promise<Response> {
    const answer = () =>
      Response.json({
        connections: desk.connections().map(({ key: secret, ...connection }) => ({
          ...connection,
          // Where a server is, on someone's network, is for whoever set it up.
          url: device.mayConnect ? connection.url : '',
          hasKey: secret !== null,
          used: desk.used({ key: secret, ...connection }),
          left: desk.left({ key: secret, ...connection }),
        })),
        models: desk.models(),
        defaults: desk.defaults(),
        mayConnect: device.mayConnect,
      });
    if (key === 'GET /models') return answer();
    if (key === 'PUT /defaults') {
      const body = await json(request);
      for (const role of ['chat', 'worker'] as const) {
        if (body[role] !== undefined && !desk.setDefault(role, identifier(body[role]))) throw new Bad("That model isn't switched on.", 409);
      }
      return answer();
    }
    const model = /^PATCH \/models\/([^/]+)$/.exec(key);
    if (model) {
      const body = await json(request);
      const { inUse, rating } = body;
      if (rating !== undefined && !(Number.isInteger(rating) && Number(rating) >= 1 && Number(rating) <= 5)) throw new Bad('A rating is 1 to 5.');
      const change = { ...(typeof inUse === 'boolean' ? { inUse } : {}), ...(rating === undefined ? {} : { rating: Number(rating) }) };
      if (!desk.changeModel(identifier(model[1]), change)) throw new Bad('That model is gone.', 404);
      return answer();
    }

    const limit = /^PUT \/connections\/([\w-]+)\/limit$/.exec(key);
    if (limit) {
      const connection = desk.connections().find(({ id }) => id === limit[1]);
      if (!connection) throw new Bad('That connection is gone.', 404);
      const { tokenLimit, period } = await json(request);
      const limited = typeof tokenLimit === 'number' && Number.isSafeInteger(tokenLimit) && tokenLimit > 0;
      if (limited && !['day', 'week', 'month'].includes(String(period))) throw new Bad('A limit is per day, week or month.');
      desk.setLimit(connection.id, limited ? tokenLimit : null, limited ? (period as Period) : null);
      return answer();
    }

    const looks = /^POST \/connections\/([\w-]+)\/look$/.exec(key);
    if (looks) {
      await desk.look(looks[1]!);
      return answer();
    }

    if (!device.mayConnect) throw new Bad('Connections are looked after in the settings of the app around this one.', 403);
    if (key === 'POST /connections') {
      const body = await json(request);
      const id = crypto.randomUUID();
      desk.saveConnection({ id, name: line(body['name']), url: address(body['url']), key: words(body['key'] ?? '').trim() || null });
      const wanted = typeof body['model'] === 'string' ? body['model'].trim().slice(0, 200) : '';
      try {
        await desk.look(id);
      } catch (error) {
        if (!wanted) {
          desk.removeConnection(id);
          throw error;
        }
      }
      if (wanted) desk.addModel(id, wanted, true);
      return answer();
    }
    const connection = /^(PATCH|DELETE|POST) \/connections\/([\w-]+)(\/models)?$/.exec(key);
    const id = connection?.[2];
    const old = desk.connections().find((c) => c.id === id);
    if (!connection || !id) throw new Bad('There is nothing here.', 404);
    if (!old) throw new Bad('That connection is gone.', 404);
    const body = await json(request);
    if (connection[3] === '/models') {
      desk.addModel(id, line(body['name']), true);
      return answer();
    }
    if (connection[1] === 'DELETE') {
      if (old.fromHost) throw new Bad('That connection belongs to the app around Paper Aero. Remove it there.', 409);
      desk.removeConnection(id);
      return answer();
    }
    const { slots } = body;
    if (slots !== undefined && !(Number.isInteger(slots) && Number(slots) >= 1 && Number(slots) <= 50)) throw new Bad('Answers at once is 1 to 50.');
    desk.saveConnection({
      ...old,
      slots: slots === undefined ? old.slots : Number(slots),
      ...(body['name'] === undefined || old.fromHost ? {} : { name: line(body['name']) }),
      ...(body['url'] === undefined || old.fromHost ? {} : { url: address(body['url']) }),
      key: typeof body['key'] === 'string' && !old.fromHost ? words(body['key']).trim() || null : old.key,
    });
    return answer();
  }

  function somewhere(value: unknown): string {
    if (value === undefined || value === null || value === MAIN) return MAIN;
    const id = identifier(value);
    if (!workers.get(id)) throw new Bad('That worker is gone.', 404);
    return id;
  }

  async function addFile(request: Request, url: URL, id: string): Promise<Response> {
    if (Number(request.headers.get('content-length')) > MAX_FILE_BYTES) throw new Bad('That file is over 25 MB.', 413);
    const bytes = await request.bytes();
    if (bytes.length > MAX_FILE_BYTES) throw new Bad('That file is over 25 MB.', 413);
    const name = (url.searchParams.get('name') ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) || 'Untitled';
    const mime = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    return Response.json(await files.add(store, id, name, mime, bytes), { status: 201 });
  }

  function fileText(id: string): Response {
    const file = store.file(id);
    if (!file || file.kind !== 'document') throw new Bad('That document is gone.', 404);
    return Response.json({ name: file.name, text: file.text });
  }

  function photo(id: string): Response {
    const file = store.file(id);
    if (!file || file.kind !== 'photo') throw new Bad('That photo is gone.', 404);
    return new Response(files.blob(id), {
      headers: {
        'content-type': file.mime,
        'cache-control': 'private, max-age=31536000, immutable',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    });
  }

  /** Asked of whoever has the photo each time, so one that was deleted or taken back is gone here too. */
  async function theirPicture(request: Request, url: URL, id: string): Promise<Response> {
    const gone = new Bad('That photo is gone.', 404);
    const source = pictures.source(id);
    const owner = source && able().find(({ name }) => name === source.capability);
    if (!owner?.picture) throw gone;
    const photo = await owner.picture(source!.ref, url.searchParams.get('size') === 'large' ? 'large' : 'small', request.signal);
    if (!photo) throw gone;
    if (!PICTURES.has(photo.mime)) throw new Bad("That photo can't be shown here.", 415);
    return new Response(photo.body, {
      headers: { 'content-type': photo.mime, 'cache-control': 'private, max-age=3600', 'content-security-policy': "default-src 'none'; sandbox" },
    });
  }

  function updates(request: Request, after: number, device: Device): Response {
    return stream<Update | { type: 'now'; rev: number }>(request, device, (send) => {
      const stop = listen(send);
      const rev = store.rev;
      chat.live(store.changedSince(after)).forEach((message) => send({ type: 'message', message }));
      workers.changedSince(after).forEach((worker) => send({ type: 'worker', worker: workers.withLive(worker) }));
      store
        .drafts()
        .filter((draft) => draft.rev > after)
        .forEach((draft) => send({ type: 'draft', draft, device: '' }));
      send({ type: 'unanswered', questions: chat.unanswered.all() });
      send({ type: 'now', rev });
      return stop;
    });
  }

  /** `begin` says what is sent, and gives back how to stop. */
  function stream<T>(request: Request, device: Device, begin: (send: (data: T) => void) => () => void): Response {
    const encoder = new TextEncoder();
    let close = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const stop = begin((data) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)));
        const heartbeat = setInterval(() => controller.enqueue(encoder.encode(': still here\n\n')), HEARTBEAT_MS);
        close = () => {
          stop();
          clearInterval(heartbeat);
          streams.get(device.id)?.delete(close);
          try {
            controller.close();
          } catch {
            // The browser closed it first.
          }
        };
        streams.set(device.id, (streams.get(device.id) ?? new Set()).add(close));
        request.signal.addEventListener('abort', close);
      },
      cancel: () => close(),
    });
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
    });
  }
}

function nothing(): Response {
  return new Response(null, { status: 204 });
}

function line(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  if (!text) throw new Bad('That needs a name.');
  return text;
}

function about(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

function address(value: unknown): string {
  const text = line(value);
  if (!URL.canParse(text) || !/^https?:$/.test(new URL(text).protocol)) throw new Bad('That address should start with http:// or https://.');
  return text;
}

/** Where a sign-in comes back to. Only ever the page that asked. */
function wayBack(value: unknown, request: Request): string {
  const text = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!text || text.origin !== request.headers.get('origin')) throw new Bad("That request didn't make sense.");
  return `${text.origin}${text.pathname}`;
}

async function json(request: Request, most = MAX_TEXT * 2): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > most) throw new Bad('That is too long to send as a message.', 413);
  try {
    const value: unknown = JSON.parse(text || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the same answer as any other malformed body.
  }
  throw new Bad("That request didn't make sense.");
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Bad("That request didn't make sense.");
  return value;
}

/** How much of an answer was read out loud before they spoke over it. */
function heardOf(value: unknown): { message: string; upTo: number } {
  const { message, upTo } = (value ?? {}) as { message?: unknown; upTo?: unknown };
  if (typeof upTo !== 'number' || !Number.isSafeInteger(upTo) || upTo < 0) throw new Bad("That request didn't make sense.");
  return { message: identifier(message), upTo };
}

function asPickedRole({ role }: Record<string, unknown>): Role | null {
  if (role !== null && !isRole(role)) throw new Bad("That request didn't make sense.");
  return role;
}

function identifiers(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) throw new Bad('That is too many files for one message.');
  return value.map(identifier);
}

function words(value: unknown): string {
  if (typeof value !== 'string') throw new Bad("That request didn't make sense.");
  if (value.length > MAX_TEXT) throw new Bad('That is too long to send as a message.', 413);
  return value;
}

/** Where things are in a folder, as someone picked them from a list. */
function asPaths(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 1_000 || !value.every((each) => typeof each === 'string' && each.length <= 4_096)) throw new Bad("That request didn't make sense.");
  return value;
}

function wholeNumber(url: URL, name: string): number {
  const value = Number(url.searchParams.get(name));
  if (!Number.isSafeInteger(value) || value < 0) throw new Bad("That request didn't make sense.");
  return value;
}
