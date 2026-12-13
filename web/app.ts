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
import icons from "../design/icons.json";
const native = window.webkit?.messageHandlers?.paper;
const token = location.hash.slice(1) || sessionStorage.getItem("paper");
if (token) {
  sessionStorage.setItem("paper", token);
  history.replaceState(null, "", "/");
}
class Paper {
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
  pid = "";
  sid = "";
  cwd = "";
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
      if (this.pid === project) this.go("project");
    });
  }
  task = "";
  error = "";
  wide = false;
  busy = false;
  folder: any = { folders: [], status: "", diff: "" };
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
          this.chatModels = await this.api("models");
          this.chatModel = this.chatModels[0] || "";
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
    return this.sessions.filter(
      (s) =>
        !s.parent_session_id && (!this.cwd || s.subfolder_cwd === this.cwd),
    );
  }
  get audit() {
    return this.data.audit.filter((l) =>
      this.sessions.some((s) => s.id === l.session_id),
    );
  }
  get pending() {
    return this.audit.filter(
      (l) => l.verdict === "ASK_HUMAN" && !l.human_decision,
    );
  }
  get team() {
    return this.sessions.filter((s) => s.parent_session_id === this.sid);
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
    if (this.cli.some(([k]) => k === kind))
      return "External agent · CLI billing";
    if (kind === "apple") return "Apple · On-device";
    const cost =
      kind === "chatgpt"
        ? "ChatGPT plan"
        : kind === "ollama"
          ? "Ollama · Local"
          : "$" + sum("cost_usd").toFixed(5);
    return (
      s.context +
      " ctx · " +
      Math.round((100 * sum("tokens_cached")) / Math.max(1, sum("tokens_in"))) +
      "% cached · " +
      cost +
      " · " +
      (this.running(s)
        ? Math.max(0, Date.now() / 1000 - s.created_at)
        : s.elapsed_ms / 1000
      ).toFixed(1) +
      "s"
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
    this.data = data;
    if (this.phone && !data.projects.some((p) => p.id === this.pid))
      this.pid = "";
    this.pid ||= data.projects[0]?.id || "";
    if (!data.endpoints.some((x) => x.id === this.endpoint)) {
      this.confirmed = false;
      this.endpoint = data.endpoints[0]?.id || "";
    }
    this.cd.markForCheck();
  }
  async folders() {
    if (!this.pid) return;
    let id = this.pid,
      cwd = this.cwd;
    let f = await this.api("folder", { id, cwd });
    if (this.pid === id && this.cwd === cwd) this.folder = f;
    this.cd.markForCheck();
  }
  connect() {
    const ws = native
      ? {}
      : new WebSocket("ws://" + location.host + "/events", token);
    let timer;
    let fileTimer;
    ws.onmessage = (event) => {
      if (event.data === "files") {
        if (!fileTimer)
          fileTimer = setTimeout(() => {
            fileTimer = null;
            this.folders().catch(() => {});
          }, 180);
        return;
      }
      if (!timer)
        timer = setTimeout(() => {
          timer = null;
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
    this.page = page;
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
    this.sid = sid;
    this.wide = false;
    if (sid) this.act(() => this.refresh());
  }
  select(pid, cwd = "") {
    this.pid = pid;
    this.cwd = cwd;
    this.folder = { folders: [], status: "", diff: "" };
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
      this.endpoint = await this.api("endpoint", {
        ...this.form,
        kind: this.kind,
      });
      this.form = this.newForm();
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
  start() {
    if (this.busy) return;
    this.busy = true;
    this.act(async () => {
      try {
        let id = await this.api("start", {
          id: this.pid,
          task: this.task,
          endpoint: this.endpoint,
          confirmReview: this.review && this.confirmed,
          confirmCode: this.external && !this.review && this.confirmed,
          cwd: this.cwd,
        });
        this.task = "";
        this.go("session", id);
        await this.refresh();
      } finally {
        this.busy = false;
      }
    });
  }
  decide(id, allow) {
    this.act(async () => {
      await this.api("decide", { id, allow });
      await this.refresh();
    });
  }
  stop() {
    this.act(() => this.api("stop", { id: this.sid }));
  }
  @HostListener("window:keydown", ["$event"]) key(e) {
    if (e.key === "Escape") this.go("project");
    if (e.altKey && e.key === "Enter") this.wide = !this.wide;
  }
}
Component({
  selector: "paper-app",
  standalone: true,
  imports: [FormsModule, CommonModule],
  template,
})(Paper);
bootstrapApplication(Paper);
