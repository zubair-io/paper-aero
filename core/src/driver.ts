import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mcp, McpError } from './mcp.ts';
import { endAll, lastLines, plainEnv, Program } from './program.ts';

/** The only tools of it that are ever used. It refuses every other by itself. */
const TOOLS = ['launch_app', 'list_windows', 'get_window_state', 'click', 'type_text', 'set_value', 'press_key', 'invoke_menu'];
/** It counts what it's used for and looks for updates, unless it's told not to. */
const QUIET = { DO_NOT_TRACK: '1', CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false', CUA_DRIVER_RS_UPDATE_CHECK: 'false' };
const START_MS = 15_000;
/** It answers before it has looked up what macOS allows it. */
const ALLOWED_MS = 10_000;
/** It holds itself to these too, in case this program is gone and can't stop it. */
export const LONGEST_MINUTES = 30;
const IDLE_MINUTES = 5;
export const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{1,200}$/;

interface Running {
  serve: Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  folder: string;
  mcp: Mcp;
}

/** Cua Driver, held to one app by its own limits. Those are fixed when it starts, so each piece of work gets one of its own. */
export class Driver {
  private running: Promise<Running> | null = null;
  /** Kept apart from the promise, so one that is still starting can be stopped too. */
  private ending: (() => void)[] = [];

  constructor(
    private readonly command: string[],
    private readonly bundle: string,
  ) {
    if (!BUNDLE_ID.test(bundle)) throw new Error('That isn’t the id of an app.');
  }

  get isOn(): boolean {
    return this.running !== null;
  }

  async call(tool: string, input: Record<string, unknown>, signal: AbortSignal): ReturnType<Mcp['call']> {
    signal.throwIfAborted();
    const { mcp } = await (this.running ??= this.start(signal).catch((error: unknown) => {
      this.close();
      throw error;
    }));
    for (const late = Date.now() + ALLOWED_MS; ; await Bun.sleep(250)) {
      signal.throwIfAborted();
      const answer = await mcp.call(tool, input, signal);
      // It says itself that nothing was started.
      if (answer.worked || !answer.said.startsWith('permissions_pending')) return answer;
      if (Date.now() > late) throw new McpError('macOS doesn’t let Cua Driver in yet. The person has to switch it on in System Settings, under Privacy & Security, in Accessibility and in Screen Recording.');
    }
  }

  /** At once, in the middle of whatever it does. */
  close(): void {
    this.running = null;
    this.ending.splice(0).forEach((end) => end());
  }

  private async start(signal: AbortSignal): Promise<Running> {
    const folder = mkdtempSync(join(tmpdir(), 'aero-'));
    chmodSync(folder, 0o700);
    const [socket, limits] = [join(folder, 's'), join(folder, 'limits.yaml')];
    writeFileSync(limits, limitsFor(this.bundle), { mode: 0o600 });
    const serve = this.spawn(['serve', '--socket', socket, '--permission-mode', 'bounded', '--capability-manifest', limits, '--approve-capability-manifest'], folder);
    const complaint = lastLines(serve.stderr);
    for (const late = Date.now() + START_MS; !existsSync(socket); await Bun.sleep(50)) {
      signal.throwIfAborted();
      if (serve.exitCode !== null || serve.signalCode !== null) throw new McpError(`Cua Driver didn’t start. ${await complaint}`.trim());
      if (Date.now() > late) throw new McpError('Cua Driver took too long to start.');
    }
    const [command, ...args] = this.command;
    // Told that it has a host, it never starts a driver without limits when this one is gone.
    const mcp = new Mcp(new Program({ name: 'Cua Driver', command: command!, args: [...args, 'mcp', '--text-only', '--socket', socket], env: { ...QUIET, CUA_DRIVER_EMBEDDED: '1' } }), null);
    this.ending.unshift(() => mcp.close());
    return { serve, folder, mcp };
  }

  private spawn(args: string[], folder: string): Running['serve'] {
    const drop = () => rmSync(folder, { recursive: true, force: true });
    try {
      const serve = Bun.spawn([...this.command, ...args], { cwd: homedir(), env: { ...plainEnv(), ...QUIET }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', detached: true });
      this.ending.push(() => (endAll(serve.pid), drop()));
      return serve;
    } catch {
      drop();
      throw new McpError('Cua Driver can’t be started. Is it still installed?');
    }
  }
}

const limitsFor = (bundle: string): string => `version: 3
expires_after: ${LONGEST_MINUTES}m
idle_timeout: ${IDLE_MINUTES}m
allow:
  tools: [${TOOLS.join(', ')}]
resources:
  apps:
    - bundle_id: ${bundle}
      launch: true
      windows: all
      terminate: deny
`;
