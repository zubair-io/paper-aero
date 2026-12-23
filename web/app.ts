import { remember, recall, forget } from "./project-models";
import { summarize } from "./usage";
import "@angular/compiler";
import {
  Component,
  inject,
  ChangeDetectorRef,
  HostListener,
} from "@angular/core";
import { bootstrapApplication } from "@angular/platform-browser";
import { FormsModule } from "@angular/forms";
import { CommonModule } from "@angular/common";
import { marked } from "marked";
import template from "./app.html";
import { PaState } from "./ui/state";
import { PaDecision } from "./ui/decision";
import { PaApprovals } from "./needs/approvals";
import { PaNeeds } from "./needs/needs";
import { PaMap } from "./map/map";
import { Route } from "./route/route";
import { PaHome } from "./home/home";
import { PaProof } from "./proof/proof";
import { PaTalk } from "./talk/talk";
import { PaGoalTabs } from "./goal/tabs";
import icons from "../design/icons.json";
const SWIFT_TEST_MARKER = "# require: swift test";
const native = window.webkit?.messageHandlers?.paper;
const token = location.hash.slice(1) || sessionStorage.getItem("paper");
if (token) {
  sessionStorage.setItem("paper", token);
  history.replaceState(null, "", "/");
}
class Paper {
  detailsId = "";
  drafts: Record<string, string> = {};
  fitChat(el) {
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }
  chatKey(event, box) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      this.sendChat(box);
    }
  }
  sending = false;
  get queued() {
    return this.data.messages.some((m) => m.role === "queued");
  }
  changedFiles(folder) {
    const patches = (folder.diff || "").split(/^diff --git /m).slice(1);
    return (folder.status || "")
      .split("\n")
      .filter((label) => label.includes("  "))
      .map((label) => {
        const path = label.slice(label.indexOf("  ") + 2);
        return {
          label,
          patch: patches.find((part) =>
            part.split("\n")[0].endsWith(" b/" + path),
          ),
        };
      });
  }
  sendChat(box) {
    const s = this.current,
      id = this.sid,
      text = this.drafts[id]?.trim();
    if (!s || !text || this.busy || this.sending || this.menu) return;
    this.sending = true;
    box.focus();
    this.act(async () => {
      try {
        await this.api("chat", {
          id,
          text,
          project: s.project_id,
          endpoint: s.endpoint_id,
          currentModel: s.model,
        });
        if (this.drafts[id]?.trim() === text) {
          this.drafts[id] = "";
          if (this.sid === id) box.style.height = "auto";
        }
        await this.refresh();
        if (this.sid === id) this.bottom();
      } finally {
        this.sending = false;
      }
    });
  }
  bottom() {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const log = document.querySelector(".thread");
        if (log) log.scrollTop = log.scrollHeight;
      }),
    );
  }

  desktop = !!native && !window.paperPhone;
  phone = !!window.paperPhone;
  cd = inject(ChangeDetectorRef);
  icons = icons;
  data: any = {
    projects: [],
    sessions: [],
    messages: [],
    endpoints: [],
    audit: [],
  };
  page = "project";
  classic = false;
  coordinator = {};
  focusWork = {};
  routeDraft = {};
  workNumber?: number;
  previousWork: any;
  mcpScope = "";
  mcpRows: any[] = [];
  mcpPreview: any;
  mcpBusy = "";
  mcpNotice = "";
  mcpOpen = "";
  mcpRemove = "";
  mcpDraft = {
    name: "",
    transport: "stdio",
    command: "",
    args: "",
    vars: "",
    url: "",
    tokenEnv: "",
  };
  mcpLoad(scope: string) {
    this.mcpScope = scope;
    this.mcpRows = [];
    this.mcpPreview = null;
    this.mcpOpen = "";
    this.mcpRemove = "";
    this.mcpRun("list");
  }
  mcpExisting(name: string) {
    return this.mcpRows.find((r) => r.name === name);
  }
  mcpRun(action: string, row: any = {}) {
    if (this.mcpBusy) return;
    const scope = this.mcpScope;
    this.mcpBusy = action;
    this.mcpNotice = "";
    this.act(async () => {
      try {
        let body: any = { name: row.name, revision: row.revision };
        if (action === "add") {
          const d = this.mcpDraft;
          let args;
          try {
            args =
              d.transport === "http" ? [] : JSON.parse(d.args.trim() || "[]");
          } catch {
            throw Error(
              'Use a JSON list of arguments, for example ["--stdio"].',
            );
          }
          body = { ...d, args, envVars: d.vars.split(/[ ,]+/).filter(Boolean) };
        } else if (action === "import") {
          body = {
            ...body,
            source: row.source,
            hash: row.hash,
            revision: this.mcpExisting(row.name)?.revision,
          };
        } else if (action === "permissions") {
          Object.assign(body, row.access);
        }
        const data = await this.api("mcp", { action, scope, ...body });
        if (action === "preview") {
          this.mcpPreview = data;
          this.mcpOpen = "import";
          return;
        }
        this.mcpRows = data.map((r) => ({
          ...r,
          count: r.access.main || r.access.children ? r.access.tools.length : 0,
        }));
        if (action === "permissions")
          this.mcpNotice = "Access saved for " + row.name + ".";
        if (action === "discover" && !this.mcpExisting(row.name).tools.length)
          this.mcpNotice =
            "No available tools were returned by " + row.name + ".";
        this.mcpRemove = "";
        if (action === "add" || action === "import" || action === "discover")
          this.mcpOpen = "server:" + body.name.trim();
        if (action === "add")
          this.mcpDraft = {
            name: "",
            transport: "stdio",
            command: "",
            args: "",
            vars: "",
            url: "",
            tokenEnv: "",
          };
      } finally {
        this.mcpBusy = "";
      }
    });
  }
  mcpTool(row: any, name: string, enabled: boolean) {
    const selected = new Set(row.access.tools || []);
    if (enabled) selected.add(name);
    else selected.delete(name);
    row.access.tools = [...selected];
  }
  pid = "";
  sid = "";

  endpoint = "";
  path = "";
  grants: { path: string; writable: boolean }[] = [];
  choosing = false;
  get allowed() {
    return (this.data.folders ?? []).filter((f) => f.project_id === this.pid);
  }
  get activeProject() {
    return this.sessions.some((s) => this.running(s));
  }
  pick(multiple = false) {
    if (this.choosing) return;
    const draft = this.grants;
    this.choosing = true;
    this.act(async () => {
      try {
        const paths = await this.api("pickFolders", { multiple });
        if (!paths.length || draft !== this.grants) return;
        if (!multiple) {
          this.path = paths[0];
          return;
        }
        for (const path of paths) {
          if (!draft.some((f) => f.path === path))
            draft.push({ path, writable: false });
        }
      } finally {
        this.choosing = false;
      }
    });
  }
  saveFolders() {
    const project = this.pid;
    this.act(async () => {
      await this.api("saveFolders", { id: project, folders: this.grants });
      await this.refresh();
      if (this.pid === project) {
        this.go("project");
        await this.folders();
      }
    });
  }
  brief = "";
  menu = "";
  search = "";
  pendingChat = "";
  catalogError = "";
  apiModels: string[] = [];
  apiStatus = "";
  manual = false;
  lookup = 0;
  timer;
  safetyOptions = [
    ["strict", "Strict", "Ask before running host commands."],
    ["balanced", "Balanced", "Skip prompts for version checks only."],
    ["trusted", "Trusted", "Currently the same rules as Balanced."],
  ];
  spendTimer;
  reportDays = 30;
  reportSeq = 0;
  report: any = null;
  pricingModel = "";
  pricingEndpoint = "";
  rates = [0, 0, 0];
  reportNote = "";
  loadSpend() {
    const seq = ++this.reportSeq,
      id = this.pid;
    this.act(async () => {
      const data = await this.api("spend", { id, days: this.reportDays });
      if (seq !== this.reportSeq || id !== this.pid || this.page !== "spend")
        return;
      const models = summarize(data.rows).map((m) => ({
        ...m,
        name: data.rows.find((r) => r.endpoint_id === m.endpoint_id)?.name,
      }));
      this.report = {
        models,
        rates: data.rates,
        total: models.reduce((n, m) => n + m.known_usd, 0),
        unknown: data.rows.filter((r) => r.usd == null).length,
        calls: data.rows.length,
      };
    });
  }
  editRate(id, model) {
    this.reportNote = "";
    this.pricingEndpoint = id;
    this.pricingModel = model;
    const ep = this.data.endpoints.find((e) => e.id === id);
    const saved = this.report?.rates.find(
      (r) => r.endpoint_id === id && r.model === model,
    );
    this.rates = JSON.parse(
      saved?.rates ||
        (ep?.default_model === model && ep.models_json) ||
        "[0,0,0]",
    );
  }
  canPrice(id) {
    return this.data.endpoints.some(
      (e) =>
        e.id === id &&
        ["compatible", "ollama", "openai", "anthropic"].includes(e.kind),
    );
  }
  saveRate() {
    this.act(async () => {
      await this.api("setRates", {
        id: this.pricingEndpoint,
        model: this.pricingModel,
        prices: this.rates,
      });
      this.pricingModel = "";
      this.reportNote = "Rates saved for future requests across projects.";
      this.loadSpend();
    });
  }
  restoreChoice() {
    const pref = recall(this.pid);
    if (pref?.endpoint === "plan" && this.data.chatgpt) {
      this.chooseChat(pref.slug);
      return;
    }
    const ep = this.data.endpoints.find((e) => e.id === pref?.endpoint);
    if (pref && !ep) forget(this.pid);
    this.choose(ep?.id || this.data.endpoints[0]?.id || "");
    if (ep && pref?.slug) this.choice = this.choiceLabel = pref.slug;
  }
  get projectGroup() {
    return this.groups.find(
      (g) =>
        g.entries.some((e) => e.id === this.endpoint) ||
        (g.kind === "chatgpt" && this.selected?.kind === "chatgpt"),
    );
  }
  openGroup(id) {
    this.modelProvider = id;
    const group = this.groups.find((g) => g.id === id);
    if (group) this.loadCatalog(group);
  }
  modelProvider = "";
  get delegates() {
    return (this.data.delegates || []).filter((d) => d.project_id === this.pid);
  }
  get canDelegate() {
    return (
      (this.canPrice(this.endpoint) || this.selected?.kind === "apple") &&
      !this.delegates.some(
        (d) =>
          d.endpoint_id === this.endpoint &&
          d.model === (this.choice || this.selected?.default_model),
      )
    );
  }
  delegate(allow, row?) {
    this.act(async () => {
      await this.api("delegate", {
        id: this.pid,
        endpoint: row?.endpoint_id || this.endpoint,
        model: row?.model || this.choice || this.selected.default_model,
        allow,
      });
      await this.refresh();
    });
  }
  get providerGroup() {
    return this.groups.find((g) => g.id === this.modelProvider);
  }
  projectPick(g, slug) {
    const m = this.groupModels(g).find((m) => m.slug === slug);
    if (!m) return;
    this.pickModel(g, m);
    if (this.endpoint) remember(this.pid, this.endpoint, this.choice);
    else if (this.pendingChat) remember(this.pid, "plan", this.pendingChat);
  }
  get canCompose() {
    return !!(this.endpoint || this.data.chatgpt);
  }
  catalogs: Record<string, any> = {};
  expanded = "";
  choice = "";
  choiceLabel = "";
  get groups() {
    const result: any[] = [];
    if (this.data.chatgpt)
      result.push({
        id: "plan",
        kind: "chatgpt",
        name: "ChatGPT",
        entries: [],
      });
    for (const e of this.data.endpoints) {
      if (e.kind === "chatgpt") continue;
      const key =
        e.kind === "compatible"
          ? e.kind + e.name + e.base_url
          : e.kind + ":" + e.name;
      let group = result.find((g) => g.key === key);
      if (!group) {
        group = { key, id: e.id, name: e.name, kind: e.kind, entries: [] };
        result.push(group);
      }
      group.entries.push(e);
    }
    return result;
  }
  groupModels(g) {
    if (g.kind === "chatgpt") return this.chatChoices;
    const models = new Map<string, any>();
    const external = this.isAgent(g);
    if (external)
      models.set("", {
        slug: "",
        display_name: "Agent default",
        endpoint: g.id,
      });
    for (const m of this.catalogs[g.id]?.models || [])
      if (g.kind !== "claude" || m.slug !== "default")
        models.set(m.slug, { ...m, endpoint: g.id });
    if (!external)
      for (const e of g.entries)
        models.set(e.default_model, {
          slug: e.default_model,
          display_name: e.default_model,
          endpoint: e.id,
          saved: true,
        });
    return [...models.values()].filter((m) =>
      this.matches(g.name + " " + m.display_name + " " + m.slug),
    );
  }
  searchModels(query: string) {
    // Searching the picker must never trigger a Keychain request.
    this.search = query;
  }
  expand(g, refresh = false) {
    this.expanded = this.expanded === g.id && !refresh ? "" : g.id;
    if (this.expanded) this.loadCatalog(g, refresh);
  }
  loadCatalog(g, refresh = false) {
    if (g.kind === "chatgpt") {
      if (!this.chatModels.length || refresh) this.chat("models");
      return;
    }
    if (["apple", "acp"].includes(g.kind) || this.catalogs[g.id]?.loading)
      return;
    if (!refresh && this.catalogs[g.id]?.models.length) return;
    const state = (this.catalogs[g.id] = {
      loading: true,
      models: this.catalogs[g.id]?.models || [],
      error: "",
    });
    this.act(async () => {
      try {
        state.models = await this.api("catalog", { id: g.id });
      } catch (e) {
        state.error = e.message;
      } finally {
        state.loading = false;
      }
    });
  }
  pickModel(g, m) {
    if (g.kind === "chatgpt") this.chooseChat(m.slug);
    else {
      this.choose(m.endpoint, this.agentMode);
      this.choice = m.saved ? "" : m.slug;
      this.choiceLabel = m.display_name;
    }
    if (this.page === "session") this.menu = "confirm";
  }
  sessionLabel(s) {
    const e = this.data.endpoints.find((x) => x.id === s.endpoint_id);
    return e && !this.isAgent(e)
      ? e.name +
          " · " +
          (e.kind === "chatgpt" ? this.chatLabel(s.model) : s.model)
      : s.model;
  }
  retry(s) {
    const e = this.data.endpoints.find((x) => x.id === s.endpoint_id);
    if (!e) {
      this.toggle("model");
      return;
    }
    this.choose(
      e.id,
      this.isAgent(e) && s.model.endsWith(" · Review") ? "review" : "code",
    );
    this.choice = s.model_choice || "";
    this.choiceLabel = this.choice;
    this.menu = "confirm";
  }
  get chatChoices() {
    const choices = !this.chatModels.length
      ? this.data.endpoints
          .filter((e) => e.kind === "chatgpt")
          .map((e) => ({
            slug: e.default_model,
            display_name: e.default_model,
          }))
      : this.chatModels;
    return choices.filter((m) =>
      this.matches("ChatGPT " + m.display_name + " " + m.slug),
    );
  }
  chatLabel(slug) {
    return this.chatModels.find((m) => m.slug === slug)?.display_name || slug;
  }
  matches(text) {
    return text.toLowerCase().includes(this.search.toLowerCase().trim());
  }
  toggle(menu) {
    this.search = "";
    this.menu = this.menu === menu ? "" : menu;
    this.expanded = "";
    if (this.menu === "library") this.modelProvider = "";
  }
  choose(id, mode = "code", model = "") {
    this.choice = "";
    this.choiceLabel = "";
    this.endpoint = id;
    this.pendingChat = model;
    this.agentMode = mode;
    this.confirmed = false;
    this.menu = "";
  }
  chooseChat(model) {
    const saved = this.data.endpoints.find(
      (e) => e.kind === "chatgpt" && e.default_model === model,
    );
    if (saved) this.choose(saved.id);
    else this.choose("", "code", model);
  }
  get modelLabel() {
    const e = this.selected;
    if (!e) return this.data.chatgpt ? "ChatGPT" : "Model";
    if (this.external)
      return (
        e.name +
        (this.choice ? " · " + this.choiceLabel : "") +
        (this.review ? " · Review" : "")
      );
    if (this.choiceLabel) return e.name + " · " + this.choiceLabel;
    return e.kind === "chatgpt"
      ? "ChatGPT · " + this.chatLabel(e.default_model)
      : e.name + " · " + e.default_model;
  }
  resize(el) {
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }
  resetLookup() {
    clearTimeout(this.timer);
    this.lookup++;
    this.apiModels = [];
    this.apiStatus = "";
    this.manual = false;
  }
  lookupModels(changedURL = false) {
    if (this.apiModels.length && !this.manual) this.form.model = "";
    this.resetLookup();
    if (changedURL) this.form.secret = "";
    const { url, secret } = this.form;
    const kind = this.kind;
    if (
      kind === "compatible"
        ? !/^https?:\/\/[^/]+/i.test(url.trim())
        : !secret.trim()
    )
      return;
    const n = this.lookup;
    this.apiStatus = "Loading models…";
    this.timer = setTimeout(async () => {
      try {
        const models = await this.api("endpointModels", { kind, url, secret });
        if (n !== this.lookup) return;
        this.apiModels = models;
        this.apiStatus = "";
        this.manual = !!this.form.model && !models.includes(this.form.model);
      } catch (e) {
        if (n === this.lookup) this.apiStatus = e.message;
      } finally {
        this.cd.markForCheck();
      }
    }, 500);
  }
  task = "";
  error = "";
  wide = false;
  busy = false;
  folder: any = { status: "", diff: "" };
  host: any = {};
  available: any = { agents: [], ollama: [], apple: false };
  cli = [
    ["codex", "Codex"],
    ["claude", "Claude Code"],
    ["opencode", "OpenCode"],
    ["acp", "ACP agent"],
  ];
  kind = "compatible";
  connecting = false;
  agentMode = "code";
  confirmed = false;
  chatModels = [];
  chatModel = "";
  localModel = "";
  removing = "";
  form = this.newForm();
  get selected() {
    if (this.pendingChat && this.data.chatgpt)
      return {
        kind: "chatgpt",
        default_model: this.pendingChat,
        name: "ChatGPT",
      };
    return this.data.endpoints.find((x) => x.id === this.endpoint);
  }
  isAgent(e) {
    return this.cli.some(([k]) => e?.kind === k);
  }
  get external() {
    return this.isAgent(this.selected);
  }
  get review() {
    return this.external && this.agentMode === "review";
  }
  get checkers() {
    return this.data.endpoints.filter((e) =>
      ["compatible", "ollama", "openai"].includes(e.kind),
    );
  }
  actUsage() {
    this.act(() => this.api("usage"));
  }
  discover() {
    this.act(async () => {
      this.available = await this.api("discover");
      this.localModel = this.available.ollama[0] || "";
    });
  }
  chat(op) {
    if (this.connecting) return;
    this.catalogError = "";
    this.act(async () => {
      this.connecting = true;
      try {
        if (op !== "models") {
          await this.api(op);
          await this.refresh();
        }
        this.chatModels = [];
        this.chatModel = "";
        if (this.data.chatgpt) {
          try {
            this.chatModels = await this.api("models");
          } catch (e) {
            this.catalogError = e.message;
            return;
          }
          this.chatModel = this.chatModels[0]?.slug || "";
          if (!this.endpoint && !this.pendingChat && this.chatModel)
            this.pendingChat = this.chatModel;
        }
      } finally {
        this.connecting = false;
      }
    });
  }
  remove(id) {
    this.act(async () => {
      await this.api("remove", { id });
      this.removing = "";
      await this.refresh();
    });
  }
  add(kind, name, model) {
    this.act(async () => {
      this.pendingChat = "";
      this.choice = "";
      this.choiceLabel = "";
      this.endpoint = await this.api("endpoint", {
        kind,
        name,
        model,
        prices: [0, 0, 0],
      });
      await this.refresh();
    });
  }
  preset(kind) {
    this.resetLookup();
    this.kind = kind;
    this.form = this.newForm();
    this.form.name =
      kind === "openai"
        ? "OpenAI API"
        : kind === "anthropic"
          ? "Anthropic API"
          : "";
  }

  newForm() {
    return { name: "", url: "", model: "", secret: "", prices: [0, 0, 0] };
  }
  get project() {
    return this.data.projects.find((x) => x.id === this.pid);
  }
  get current() {
    return this.data.sessions.find((x) => x.id === this.sid);
  }
  get sessions() {
    return this.data.sessions.filter((s) => s.project_id === this.pid);
  }
  get runs() {
    return this.sessions.filter((s) => !s.parent_session_id);
  }
  get audit() {
    return this.data.audit.filter((l) =>
      this.sessions.some((s) => s.id === l.session_id),
    );
  }
  get pending() {
    return this.audit.filter(
      (l) =>
        l.verdict === "ASK_HUMAN" &&
        !l.human_decision &&
        (this.page !== "session" ||
          l.session_id === this.sid ||
          this.team.some((t) => t.id === l.session_id)),
    );
  }
  get teamLines() {
    return this.team.map((t) => ({
      id: t.id,
      name: t.task.split(/\s+/).slice(0, 4).join(" "),
      kind: "work",
      state: t.status,
      model: t.model,
    }));
  }
  get team() {
    return this.sessions.filter((s) => s.parent_session_id === this.sid);
  }
  sessionSpend(s) {
    const group = [s];
    for (const member of group)
      group.push(
        ...this.sessions.filter((t) => t.parent_session_id === member.id),
      );
    const known = group.reduce((n, m) => n + m.cost_usd, 0);
    const missing = group.reduce((n, m) => n + (m.unpriced || 0), 0);
    return (
      (known > 0 ? " · ~$" + known.toFixed(5) : "") +
      (missing ? " · " + missing + " unpriced" : "")
    );
  }
  get meter() {
    let s = this.current;
    if (!s) return "";
    let group = [s];
    for (let member of group)
      group.push(
        ...this.sessions.filter((t) => t.parent_session_id === member.id),
      );
    const sum = (k) => group.reduce((n, m) => n + m[k], 0);
    const kind = this.data.endpoints.find((e) => e.id === s.endpoint_id)?.kind;
    const elapsed =
      (this.running(s)
        ? Math.max(0, Date.now() / 1000 - (s.run_started || s.created_at))
        : s.elapsed_ms / 1000
      ).toFixed(1) + "s";
    if (this.phone) return elapsed;
    const paid = sum("cost_usd");
    const partial = sum("unpriced");
    const cost =
      paid > 0
        ? "~$" +
          paid.toFixed(5) +
          (partial ? " + " + partial + " unpriced" : "")
        : this.cli.some(([k]) => k === kind)
          ? "External agent · CLI billing"
          : kind === "apple"
            ? "Apple · On-device"
            : kind === "chatgpt"
              ? "ChatGPT plan"
              : kind === "ollama"
                ? "Ollama · Local"
                : "Unpriced";
    return (
      s.context +
      " ctx · " +
      Math.round((100 * sum("tokens_cached")) / Math.max(1, sum("tokens_in"))) +
      "% cached · " +
      cost +
      " · " +
      elapsed
    );
  }
  running(s) {
    return ["running", "waiting_approval"].includes(s.status);
  }
  markdown(s) {
    return marked.parse(s.replace(/</g, "&lt;").replace(/!\[/g, "["));
  }
  parse(s) {
    return JSON.parse(s);
  }
  theme() {
    const t =
      document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    localStorage.setItem("theme", t);
  }
  share() {
    this.act(() =>
      this.api("share", { id: this.pid, name: this.project.name }),
    );
  }
  async api(op, params = {}) {
    if (native) {
      const response = JSON.parse(
        await native.postMessage(JSON.stringify({ op, ...params })),
      );
      if (response.error) throw Error(response.error);
      return response.data;
    }
    const res = await fetch("/api", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ op, ...params }),
    });
    if (res.status === 401)
      throw Error("Open the private link printed by Paper Aero.");
    const data = await res.json();
    if (!res.ok) throw Error(data.error);
    return data;
  }
  async act(fn) {
    this.error = "";
    try {
      await fn();
    } catch (e) {
      this.error = e.message;
    } finally {
      this.cd.markForCheck();
    }
  }
  seq = 0;
  async refresh() {
    const n = ++this.seq;
    const data = await this.api("state", { id: this.sid });
    if (n !== this.seq) return;
    const log = document.querySelector(".thread");
    if (
      this.sid &&
      log &&
      log.scrollHeight - log.scrollTop - log.clientHeight < 48
    )
      this.bottom();
    const initial = !this.pid;
    this.data = data;
    if (!data.chatgpt) {
      this.pendingChat = "";
      this.chatModels = [];
      this.catalogError = "";
    }
    if (this.phone && !data.projects.some((p) => p.id === this.pid))
      this.pid = "";
    this.pid ||= data.projects[0]?.id || "";
    if (initial && this.pid && !this.phone) this.restoreChoice();
    if (
      !this.pendingChat &&
      (this.endpoint || data.endpoints.length) &&
      !data.endpoints.some((x) => x.id === this.endpoint)
    ) {
      this.confirmed = false;
      this.choose(data.endpoints[0]?.id || "");
    }
    this.cd.markForCheck();
  }
  folderSeq = 0;
  async folders() {
    const id = this.pid;
    if (!id) return;
    const seq = ++this.folderSeq;
    const result = await this.api("folder", { id });
    if (this.pid !== id || seq !== this.folderSeq) return;
    const repositories =
      result.repositories ??
      (result.status && result.status !== "Not a Git repository."
        ? [
            {
              ...result,
              name: this.project?.name,
              mount: "/workspace",
              writable: true,
            },
          ]
        : []);
    result.repositories = repositories.map((repo) => ({
      ...repo,
      files: this.changedFiles(repo),
    }));
    this.folder = result;
    this.cd.markForCheck();
  }
  connect() {
    const ws = native
      ? {}
      : new WebSocket("ws://" + location.host + "/events", token);
    let timer;
    let fileTimer,
      dirty = false;
    const updateFiles = async () => {
      dirty = false;
      try {
        await this.folders();
      } catch {
        /* A manual refresh can retry after a disconnect. */
      } finally {
        fileTimer = dirty ? setTimeout(updateFiles, 300) : null;
      }
    };
    let managerTimer;
    ws.onmessage = (event) => {
      if (this.page === "manager" && !managerTimer) {
        managerTimer = setTimeout(() => {
          managerTimer = null;
          if (this.page !== "manager" || this.managerDirty || this.managerBusy)
            return;
          const seq = this.managerSeq,
            id = this.pid;
          this.act(async () => {
            const update = await this.api("manager", { id });
            if (
              this.page === "manager" &&
              seq === this.managerSeq &&
              id === this.pid &&
              !this.managerDirty &&
              !this.managerBusy
            )
              this.applyManager(update);
          });
        }, 1800);
      }
      if (event.data === "files") {
        dirty = true;
        if (!fileTimer) fileTimer = setTimeout(updateFiles, 180);
        return;
      }
      if (!timer)
        timer = setTimeout(() => {
          timer = null;
          if (this.page === "spend" && !this.spendTimer)
            this.spendTimer = setTimeout(() => {
              this.spendTimer = null;
              if (this.page === "spend") this.loadSpend();
            }, 1500);
          this.act(() => this.refresh());
        }, 80);
    };
    if (native) {
      window.paperEvent = (type) => ws.onmessage({ data: type });
      return;
    }
    ws.onclose = () => setTimeout(() => this.connect(), 2500);
    ws.onopen = () => this.act(() => this.refresh());
  }
  ngOnInit() {
    document.documentElement.dataset.theme =
      localStorage.getItem("theme") || "dark";
    this.act(async () => {
      await this.refresh();
      this.connect();
      await this.folders();
      setInterval(() => {
        if (!document.hidden) {
          this.cd.markForCheck();
        }
      }, 2500);
      this.host = await this.api("host");
    });
  }
  go(page, sid = "") {
    this.error = "";
    this.detailsId = "";
    if (sid !== this.sid) this.data.messages = [];
    if (this.managerDraft && page !== "new") {
      Object.assign(this, this.previousDraft);
      this.previousDraft = undefined;
      this.managerDraft = false;
    }
    if (page !== "new" && this.previousWork) {
      Object.assign(this, this.previousWork);
      this.previousWork = undefined;
      this.workNumber = undefined;
    }
    this.page = page;
    this.menu = "";
    this.search = "";
    this.resetLookup();
    if (page === "spend") {
      this.report = null;
      this.pricingModel = this.reportNote = "";
      this.loadSpend();
    }
    if (page === "manager") this.loadManager();
    else if (page !== "new") {
      this.managerDraft = false;
      this.manager = null;
    }
    if (page === "new") {
      requestAnimationFrame(() => {
        document.getElementById("sessionTitle")?.focus();
        const el = document.getElementById("brief");
        if (el) this.resize(el);
      });
    }
    this.path = "";
    this.grants =
      page === "folders"
        ? this.allowed.map((f) => ({ path: f.path, writable: !!f.writable }))
        : [];
    this.confirmed = false;
    if (page === "endpoints") {
      this.discover();
      this.preset("compatible");
    } else this.form = this.newForm();
    if (
      page === "project" &&
      !this.phone &&
      (this.sid || this.selected == null)
    )
      this.restoreChoice();
    this.sid = sid;
    // The map and the proof sheet want the whole width.
    this.wide = page === "map" || page === "proof";
    if (page === "diff") this.act(() => this.folders());
    if (sid) {
      this.act(() => this.refresh());
      this.act(() => this.folders());
    }
  }
  select(pid) {
    if (this.pid !== pid) {
      if (this.managerDraft || this.previousWork) this.go("project");
      this.task = "";
      this.brief = "";
    }
    this.pid = pid;
    this.restoreChoice();

    this.folder = { status: "", diff: "" };
    this.go("project");
    this.act(() => this.folders());
  }
  saveProject() {
    this.act(async () => {
      let id = await this.api("project", {
        path: this.path,
        folders: this.grants,
      });
      this.path = "";
      await this.refresh();
      this.select(id);
    });
  }
  saveEndpoint() {
    this.act(async () => {
      this.pendingChat = "";
      this.choice = "";
      this.choiceLabel = "";
      this.endpoint = await this.api("endpoint", {
        ...this.form,
        model: this.form.model || (!this.manual && this.apiModels[0]),
        kind: this.kind,
      });
      this.form = this.newForm();
      if (this.pid) remember(this.pid, this.endpoint, "");
      await this.refresh();
      this.go(this.pid ? "project" : "endpoints");
    });
  }
  policy(mode, checker) {
    this.act(async () => {
      await this.api("policy", { id: this.pid, mode, checker });
      await this.refresh();
    });
  }
  manager: any = null;
  managerRows: any[] = [{ title: "", check: "" }];
  managerObjective = "";
  managerSaved = "";
  managerSwift = false;
  managerVisualPath = "";
  managerVisualExpected = "";
  get managerVisualReady() {
    return Boolean(
      this.managerVisualPath.trim() && this.managerVisualExpected.trim(),
    );
  }
  visualShots: Record<string, any> = {};

  managerBusy = false;
  managerDraft = false;
  assignments = { coder: "", reviewer: "", autoRepair: false };
  readonly roles = ["coder", "reviewer"];
  roleFor(run, child) {
    const key = child.endpoint_id + "/" + child.model;
    return key === run.coder
      ? "Coder"
      : key === run.reviewer
        ? "Reviewer"
        : "Agent";
  }
  previousDraft: any;
  get managerDirty() {
    return (
      this.managerSwift !==
        !!this.manager?.stages?.at(-1)?.check?.endsWith("\n" + SWIFT_TEST_MARKER) ||
      !this.manager?.version ||
      this.managerObjective !== this.manager.objective ||
      JSON.stringify(this.managerRows) !==
        JSON.stringify(
          this.manager.stages.map(({ title, check }) => ({
            title,
            check: this.stripSavedCheck(check),
          })),
        )
    );
  }
  managerSeq = 0;
  loadManager() {
    const id = this.pid;
    if (!id) return;
    this.assignments = { coder: "", reviewer: "", autoRepair: false };
    this.managerVisualPath = "";
    this.managerVisualExpected = "";
    this.visualShots = {};
    const seq = ++this.managerSeq;
    this.manager = null;
    this.managerRows = [{ title: "", check: "" }];
    this.managerObjective = "";
    this.managerSaved = "";
    this.managerSwift = false;

    this.act(async () => {
      const data = await this.api("manager", { id });
      if (seq !== this.managerSeq || id !== this.pid) return;
      this.applyManager(data);
    });
  }
  applyManager(data) {
    this.manager = data;
    this.managerObjective = data.objective || "";
    this.managerSwift = Boolean(
      data.stages &&
        data.stages.length &&
        this.stripSavedCheck(data.stages[data.stages.length - 1].check) !==
          String(data.stages[data.stages.length - 1].check || "").trim(),
    );
    this.managerRows =
      data.stages && data.stages.length
        ? data.stages.map((row) => ({
            title: row.title || "",
            check: this.stripSavedCheck(row.check),
          }))
        : [{ title: "", check: "" }];
  }
  addCriterion() {
    if (this.managerRows.length < 12)
      this.managerRows.push({ title: "", check: "" });
  }
  stripSavedCheck(check) {
    let text = String(check || "");
    while (text.endsWith("\n" + SWIFT_TEST_MARKER))
      text = text.slice(0, -(SWIFT_TEST_MARKER.length + 1));
    const trimmed = text.trimEnd();
    return trimmed === SWIFT_TEST_MARKER ? "" : trimmed;
  }
  draftManager() {
    const id = this.pid;
    if (!id || this.managerBusy) return;
    const objective = this.managerObjective.trim();
    const model = this.choice || this.selected?.default_model;
    if (!objective) {
      this.error = "Enter an objective before drafting milestones.";
      this.cd.markForCheck();
      return;
    }
    if (!model) {
      this.error = "Select a model before drafting milestones.";
      this.cd.markForCheck();
      return;
    }
    if (!["compatible","ollama"].includes(this.selected?.kind)) {
      this.error = "Select a compatible or Ollama model before drafting.";
      this.cd.markForCheck();
      return;
    }
    if (
      this.managerRows.some(
        (row) => String(row.title || "").trim() || String(row.check || "").trim(),
      )
    ) {
      this.error = "Criteria must be empty before drafting milestones.";
      this.cd.markForCheck();
      return;
    }
    const seq = this.managerSeq;
    this.managerBusy = true;
    this.error = "";
    this.act(async () => {
      try {
        const data = await this.api("draftManager", {
          id,
          endpoint: this.endpoint,
          model,
          objective,
        });
        if (seq !== this.managerSeq || id !== this.pid) return;
        const stages = Array.isArray(data?.stages) ? data.stages : [];
        this.managerRows = stages.length
          ? stages.map((row) => ({
              title: row.title || "",
              check: this.stripSavedCheck(row.check),
            }))
          : [{ title: "", check: "" }];
      } finally {
        if (id === this.pid) {
          this.managerBusy = false;
          this.cd.markForCheck();
        }
      }
    });
  }
  saveManager() {
    const id = this.pid;
    if (!id || this.managerBusy) return;
    const objective = this.managerObjective.trim();
    const stages = this.managerRows
      .map((row) => ({
        title: row.title.trim(),
        check: this.stripSavedCheck(row.check.trim()),
      }))
      .filter((row) => row.title || row.check);
    if (
      !objective ||
      !stages.length ||
      stages.some((row) => !row.title || !row.check)
    ) {
      this.error =
        "Add an objective and a title and check for each criterion before saving.";
      this.cd.markForCheck();
      return;
    }
    if (this.managerSwift && stages.length) {
      const last = stages[stages.length - 1];
      last.check = last.check + "\n" + SWIFT_TEST_MARKER;
    }
    this.managerBusy = true;
    this.managerSaved = "";
    this.act(async () => {
      try {
        const data = await this.api("saveManager", {
          id,
          version: this.manager?.version || 0,
          objective,
          stages,
        });
        if (id !== this.pid) return;
        this.applyManager(data);
        this.managerSaved = "Saved version " + data.version + ".";
        await this.refresh();
      } finally {
        this.managerBusy = false;
      }
    });
  }
  startManagerGoal() {
    const data = this.manager;
    if (!data || this.managerDirty || this.managerBusy) return;
    const { coder, reviewer } = this.assignments;
    if (coder && coder === reviewer) {
      this.error = "Choose a different reviewer.";
      return;
    }
    if (
      Boolean(this.managerVisualPath.trim()) !==
      Boolean(this.managerVisualExpected.trim())
    ) {
      this.error =
        "Fill both the visual path and the expected text, or leave both empty.";
      this.cd.markForCheck();
      return;
    }
    this.previousDraft = {
      task: this.task,
      brief: this.brief,
      goalMode: this.goalMode,
      goalReview: this.goalReview,
      milestones: this.milestones,
    };
    const plan = data.stages
      .map(
        (row, i) =>
          i +
          1 +
          ". " +
          row.title +
          (row.check ? " — sandbox check: " + row.check : ""),
      )
      .join("\n");
    this.task = data.objective;
    this.brief =
      "Follow project manager version " + data.version + ".\n\n" + plan;
    if (coder)
      this.brief +=
        "\n\nDelegate implementation to " +
        coder +
        " using subagent spawn --async. Wait for completion.";
    if (reviewer)
      this.brief += this.assignments.autoRepair
        ? "\n\nAfter implementation delegate an independent review to " +
          reviewer +
          " using subagent spawn --async. Wait for the review. After a BLOCK, stop and return so Paper Aero dispatches one repair. Do not fix it yourself."
        : "\n\nAfter implementation delegate an independent review to " +
          reviewer +
          " using subagent spawn --async. Wait for the review. Resolve blocking correctness findings only. Re-review any new implementation.";
    if (this.managerSwift)
      this.brief +=
        "\n\nFor each milestone batch edits, then run swift test from the repository root. Approved tests must pass before advancing.";
    if (this.managerVisualReady)
      this.brief +=
        "\n\nPaper Aero will automatically inspect " +
        this.managerVisualPath.trim() +
        " (static HTML with inline CSS only) at 1280×800 and 393×852 for visible text " +
        this.managerVisualExpected.trim() +
        ".";
    this.milestones = data.stages.map((row) => ({
      title: row.title,
      check: row.check || "",
      mac: "",
      routes: "",
      rawFiles: null,
    }));
    this.goalMode = true;
    this.goalReview = true;
    this.managerDraft = true;
    this.go("new");
  }
  get managerRuns() {
    return this.manager?.runs || [];
  }
  get managerEvidence() {
    return this.manager?.evidence || [];
  }
  get managerCurrent() {
    return this.managerEvidence.filter((e) => e.current);
  }
  get managerHistory() {
    return this.managerEvidence.filter((e) => !e.current);
  }
  managerSession(id) {
    return this.sessions.find((s) => s.id === id);
  }
  managerTask(id) {
    return this.managerSession(id)?.task.split("\n")[0] || id;
  }
  managerChildren(id) {
    return this.sessions.filter((s) => s.parent_session_id === id);
  }
  managerRunCost(id) {
    const s = this.managerSession(id);
    if (!s) return "—";
    return (
      this.sessionSpend(s).replace(/^ · /, "") ||
      (this.isAgent(this.data.endpoints.find((e) => e.id === s.endpoint_id))
        ? "External agent · CLI billing"
        : "No metered cost")
    );
  }
  managerRunStatus(id) {
    const s = this.managerSession(id);
    if (!s) return "Not in project";
    return s.status === "failed"
      ? "Failed"
      : s.status === "waiting_approval"
        ? "Needs you"
        : s.status === "completed" && s.check_cmd == null
          ? "Replied"
          : (s.status || "").replace(/_/g, " ");
  }
  managerStale(e) {
    const reasons = [];
    if (e.version !== (this.manager?.version || 0))
      reasons.push(
        "version " +
          e.version +
          " is not current version " +
          (this.manager?.version || 0),
      );
    if ((e.digest || "") !== (this.manager?.digest || ""))
      reasons.push("source digest changed");
    if (e.result !== "passed") reasons.push("check " + (e.result || "failed"));
    return reasons.join(" · ") || "not valid for the current plan";
  }
  managerStamp(seconds) {
    return seconds ? new Date(seconds * 1000).toLocaleString() : "—";
  }
  goalMode = false;
  /** The newest goal report on Home, for the peek above a goal. */
  homeLast: any = null;
  milestones = [{ title: "", check: "", mac: "", routes: "", rawFiles: null }];
  goalHistory = {};
  drafting = false;
  get needsReview() {
    return this.milestones.some(
      (s) => s.mac === "ios-run" || s.mac === "ios-static",
    );
  }
  draftGoal() {
    const task = [this.task.trim(), this.brief.trim()]
      .filter(Boolean)
      .join("\n\n");
    if (!task || !this.endpoint || this.drafting) return;
    this.drafting = true;
    this.act(async () => {
      try {
        const rows = await this.api("draftGoal", {
          task,
          endpoint: this.endpoint,
          model: this.choice || undefined,
        });
        this.milestones = rows.map((row) => ({
          ...row,
          routes: (row.routes || []).join(", "),
        }));
        this.goalReview = true;
      } finally {
        this.drafting = false;
      }
    });
  }
  goalDetails(id) {
    this.act(async () => {
      this.goalHistory[id] = await this.api("checks", { id });
    });
  }
  extendGoal(id) {
    this.act(async () => {
      await this.api("extendGoal", { id });
      await this.refresh();
    });
  }
  goalReview = true;
  shots = {};
  argsText(l) {
    try {
      const a = JSON.parse(l.args_json);
      return [l.binary, ...(Array.isArray(a) ? a : [])].join(" ");
    } catch {
      return l.binary;
    }
  }
  isGoal(s) {
    return !!s && !s.parent_session_id && s.stages != null;
  }
  openGoals() {
    return this.sessions.filter((s) =>
      ["blocked", "review", "paused"].includes(s.status),
    );
  }
  acknowledgeInterruption(id) {
    this.act(async () => {
      await this.api("acknowledgeInterruption", { id });
      await this.refresh();
    });
  }
  acceptGoal(id, op = "acceptGoal") {
    this.act(async () => {
      await this.api(op, { id });
      await this.refresh();
    });
  }
  verifyViewerSummary: Record<string, string> = {};
  viewerExecutable = "";
  viewerSample = "";
  viewerReference = "";
  verifyViewer(id, executable, sample, reference) {
    executable = (executable || "").trim();
    sample = (sample || "").trim();
    reference = (reference || "").trim();
    if (!executable || !sample || !reference) return;
    this.act(async () => {
      const res = await this.api("verifyViewer", {
        id,
        executable,
        sample,
        reference,
        confirm: true,
      });
      this.verifyViewerSummary[id] = res?.summary || "";
      await this.refresh();
    });
  }
  viewShot(id) {
    this.act(async () => {
      this.shots[id] = await this.api("simulatorShot", { id });
    });
  }
  viewVisualShot(id, size) {
    if (!["desktop", "phone"].includes(size)) return;
    if (this.visualShots[id]?.[size]) {
      delete this.visualShots[id][size];
      return;
    }
    const project = this.pid,
      seq = this.managerSeq;
    this.act(async () => {
      const image = await this.api("visualShot", { id, project, size });
      if (this.pid === project && seq === this.managerSeq)
        this.visualShots[id] = { [size]: image };
    });
  }
  start() {
    const resume = this.page === "session" ? this.sid : "";
    if (this.busy || this.drafting || (!resume && !this.task.trim())) return;
    const project = this.pid,
      choice = this.choice;
    const text = [this.task.trim(), this.brief.trim()]
      .filter(Boolean)
      .join("\n\n");
    if (!this.selected) {
      this.toggle("model");
      return;
    }
    if (this.managerDraft && this.external) {
      this.error = "Choose a model that supports goal checks.";
      return;
    }
    if ((resume || this.external) && !this.confirmed) {
      this.menu = "confirm";
      return;
    }
    this.menu = "";
    const confirmReview = this.review && this.confirmed;
    const confirmCode = this.external && !this.review && this.confirmed;
    this.busy = true;
    this.act(async () => {
      try {
        let endpoint = this.endpoint;
        if (this.pendingChat) {
          const model = this.pendingChat;
          endpoint = await this.api("endpoint", {
            kind: "chatgpt",
            name: "ChatGPT",
            model,
            prices: [0, 0, 0],
          });
          this.endpoint = endpoint;
          this.pendingChat = "";
          await this.refresh();
        }
        const id = await this.api(resume ? "restart" : "start", {
          id: resume || project,
          work: resume ? undefined : this.workNumber,
          task: text,
          goal:
            !resume && !this.review && this.goalMode
              ? {
                  stages: this.milestones.map((row, i) => ({
                    title:
                      row.title.trim() ||
                      (i === 0
                        ? "Complete the original objective"
                        : "Milestone " + (i + 1)),
                    check: row.check,
                    mac: row.mac,
                    rawFiles:
                      row.mac === "ios-static" ? row.rawFiles : undefined,
                    routes:
                      row.mac === "ios-static" && row.routes.trim()
                        ? row.routes.split(",").map((a) => a.trim())
                        : undefined,
                  })),
                  review: this.goalReview,
                  ...(this.managerDraft && this.managerVisualReady
                    ? {
                        visual: {
                          path: this.managerVisualPath.trim(),
                          expected: this.managerVisualExpected.trim(),
                        },
                      }
                    : {}),
                  ...(this.managerDraft ? this.assignments : {}),
                  managerVersion:
                    this.managerDraft && this.manager?.version
                      ? this.manager.version
                      : undefined,
                }
              : undefined,
          endpoint,
          model: choice || undefined,
          confirmReview,
          confirmCode,
        });
        remember(project, endpoint, choice);
        if (
          this.pid === project &&
          (resume ? this.sid === resume : this.page === "new")
        ) {
          if (!resume && !this.managerDraft) {
            this.goalMode = false;
            this.managerDraft = false;
            this.previousDraft = undefined;
            this.milestones = [
              { title: "", check: "", mac: "", routes: "", rawFiles: null },
            ];
            this.goalReview = true;
            this.task = "";
            this.brief = "";
          }
          this.go("session", id);
        }
        await this.refresh();
      } finally {
        this.confirmed = false;
        this.busy = false;
      }
    });
  }
  decide(id, allow, retry = false) {
    this.act(async () => {
      await this.api("decide", { id, allow, retry });
      await this.refresh();
    });
  }
  approveViewer(id, executable, sample, reference) {
    this.act(async () => {
      await this.api("decide", {
        id,
        allow: true,
        viewer: { confirm: true, executable, sample, reference },
      });
      await this.refresh();
    });
  }
  stop() {
    this.act(() => this.api("stop", { id: this.sid }));
  }
  @HostListener("window:keydown", ["$event"]) key(e) {
    if (e.key === "Escape" && !this.busy) {
      if (this.menu) this.menu = "";
      else if (this.detailsId) this.detailsId = "";
      else this.go("project");
    }
    if (e.altKey && e.key === "Enter") this.wide = !this.wide;
  }
}
Component({
  selector: "paper-app",
  standalone: true,
  imports: [
    FormsModule,
    CommonModule,
    PaState,
    PaDecision,
    PaApprovals,
    PaNeeds,
    PaMap,
    PaHome,
    Route,
    PaProof,
    PaTalk,
    PaGoalTabs,
  ],
  template,
})(Paper);
bootstrapApplication(Paper);
