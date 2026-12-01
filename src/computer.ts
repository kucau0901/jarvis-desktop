/**
 * Jarvis using this Mac for its person (jarvis-voice-agent docs/DESIGN.md,
 * "The Mac"): a command run in their shell, an app opened, its window read, a
 * press, typing, keys, scrolling; and a Claude Code build their tap on a card
 * started (src/build.ts). An app is used where it is, behind the one
 * its person works in or not, so they go on working; it comes to the front
 * only when they say so, for what cannot be done from behind.
 *
 * Off until its person turns on "Let Jarvis control this Mac" in the menu bar.
 * The first time, the page in Jarvis's window, signed in as them, makes this
 * Mac a device of theirs and hands its token over once; it is kept here, in
 * the keychain, never in the page, and this process opens its own socket to
 * Jarvis with it. Requests come on that socket and are answered there, one at
 * a time. While one runs a banner says so on the screen, with a Stop button;
 * the Stop shortcut does the same from anywhere and turns control off. Every
 * request is written to a log here.
 *
 * A command Jarvis asks to run in the background (src/background.ts) is
 * answered at once and goes on past the request, and past this app quitting:
 * three at once at most, never the same one twice at once, six hours each.
 * Its log stays here, read only by a poll Jarvis asks for; when it ends, a
 * notification says so (no output) and this Mac tells Jarvis by its own
 * request, once. While any run, the menu bar's mark shows, with a menu to stop
 * each; the banner stays for what Jarvis does in the foreground. Stop ends
 * them too, and its shortcut is held while any run, control on or off;
 * turning control off from the menu does not end them.
 *
 * What it will not do is the app's own rules (rules.ts), checked here and by
 * the helper at the moment it acts: no typing, keys or presses into a
 * terminal, System Settings, a password prompt, a password app or Jarvis
 * itself; never a password field; it opens an app or a web address, never a
 * file. Jarvis decides when it may ask at all.
 */
import { app, BrowserWindow, globalShortcut, ipcMain, Notification, powerMonitor, powerSaveBlocker, screen, shell, systemPreferences, type MenuItemConstructorOptions, type WebContents } from "electron";
import { execFile } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { openSecret, sealSecret, type Config } from "./config.ts";
import { Helper } from "./helper.ts";
import { check, list, markReported, pollOf, prune, running, startBackground, stopAll, stopOne } from "./background.ts";
import { collect, findClaude, runRound, stopBuilds, tidyUp } from "./build.ts";
import { ranHow, runCommand, stopCommands } from "./run.ts";
import { screenshot } from "./screen.ts";
import { answerOf, backoff, BEAT_MS, buildFileUrl, buildSourceUrl, buildUrl, CHECK_MS, commandUrl, endWords, eventsUrl, gotOf, helloOf, isMacToken, keyCombo, LOCKED_APP, mayOpen, mayStart, nearApps, plainName, POLL_MARGIN_MS, readBuild, readProcess, readRequest, REFUSED_APPS, reportAnswer, reportOf, spanOf, STOP_SHORTCUT, type BuildRequest, type ComputerRequest, type Ended, type ProcessRequest } from "./rules.ts";

const exec = promisify(execFile);

export interface ComputerDeps {
  config(): Config | null;
  save(c: Config): void;
  /** The page in Jarvis's window, signed in as its person: only it may link this Mac. */
  page(): WebContents | null;
  /** The Cloudflare Access service token, when one is set. */
  access(): { id: string; secret: string } | null;
  /** The tray's menu again, and its icon's mark while Jarvis works here. */
  refresh(): void;
  working(on: boolean): void;
}

type Status = "off" | "linking" | "connecting" | "on";

/** How long the page has to link this Mac, and what is kept of the log. */
const LINK_MS = 30_000;
const LOG_LINES = 500;
/** Time kept back from what Jarvis gives a command, for the answer to travel. */
const MARGIN_MS = 3_000;

let deps: ComputerDeps;
let helper: Helper;
let status: Status = "off";
let socket: WebSocket | null = null;
let attempt = 0;
let retry: NodeJS.Timeout | undefined;
let ping: NodeJS.Timeout | undefined;
let linking: NodeJS.Timeout | undefined;
let busy = false;
/** Stop was pressed: from then until the socket is closed, nothing new is taken. */
let stopping = false;
/** A round of a Claude Code build running here, or what it made being sent back (src/build.ts): one at a time, beside what else Jarvis asks. */
let building = false;
/** Kept awake a while after a round, for the job's answer to come. */
let awakeTail: NodeJS.Timeout | undefined;
let awakeUntil = 0;
let awake: number | null = null;
/** Looking at background commands while any run; those whose end a notification has said; those whose report is on its way. */
let watch: NodeJS.Timeout | undefined;
const told = new Set<string>();
const sending = new Set<string>();
/** Reports Jarvis said to send again later (over this Mac's allowance, outside its hours): sent on connecting, not at every look. */
const held = new Set<string>();
let banner: BrowserWindow | null = null;
let bannerTimer: NodeJS.Timeout | undefined;

const logFile = () => join(app.getPath("userData"), "computer.log");
/** Where background commands keep their logs, exit files and manifest (src/background.ts). */
const commandsDir = () => join(app.getPath("userData"), "commands");

/** A command as a line of a menu or a notification: one line, cut short. */
function short(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
}

function note(text: string): void {
  if (Notification.isSupported()) new Notification({ title: "Jarvis", body: text }).show();
}

function set(s: Status): void {
  status = s;
  deps.refresh();
}

/** One line a request: when, what, and how it went. */
function log(r: ComputerRequest, ok: boolean, said: string): void {
  const what = r.op === "do" ? `${r.act}${r.element ? ` ${r.element}` : ""}${r.text && r.act !== "type" ? ` ${r.text}` : r.act === "type" ? ` (${r.text?.length ?? 0} characters)` : ""}` : r.op === "run" ? `run ${r.text}` : `look at ${r.text ?? "the app in front"}${r.picture ? " with a screenshot" : ""}`;
  logLine(what, ok, said);
}

function logLine(what: string, ok: boolean, said: string): void {
  const line = `${new Date().toISOString()} ${ok ? "ok " : "no "} ${what.replace(/\s+/g, " ").slice(0, 300)}${ok ? "" : ` (${said.replace(/\s+/g, " ").slice(0, 120)})`}\n`;
  try {
    appendFileSync(logFile(), line, { mode: 0o600 });
    if (statSync(logFile()).size > 200_000) writeFileSync(logFile(), `${readFileSync(logFile(), "utf8").split("\n").slice(-LOG_LINES).join("\n")}`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

export function initComputer(d: ComputerDeps): void {
  deps = d;
  helper = new Helper(app.isPackaged ? join(process.resourcesPath, "jarvis-control") : join(app.getAppPath(), "build", "native", "jarvis-control"));
  ipcMain.on("jd:computerLinked", (e, r: { token?: unknown; error?: unknown }) => linked(e.sender, r));
  ipcMain.on("jd:computerStop", (e) => {
    if (banner && e.sender === banner.webContents) void stop();
  });
  powerMonitor.on("resume", reconnectNow);
  powerMonitor.on("unlock-screen", reconnectNow);
  // What ran in the background while the app was closed: how each ended (its exit file, or lost), said and
  // reported; those still running watched again from their own start, so their six hours still hold.
  try {
    // Those found ended before this launch had their notification then; only what check() finds now has one.
    for (const b of list(commandsDir())) if (b.end) told.add(b.id);
    check(commandsDir());
    prune(commandsDir());
  } catch (e) {
    logLine("look at the background commands", false, e instanceof Error ? e.message : String(e));
  }
  backgroundChanged();
  if (deps.config()?.computerOn) turnOn();
  else deps.refresh();
}

/** The address changed: a token is only for the Jarvis that made it (main.ts drops it), so control is off. */
export function addressChanged(): void {
  close();
  set("off");
}

/** The tray's part: the switch, and while it is on, what macOS allows it and the log. */
export function computerMenu(): MenuItemConstructorOptions[] {
  if (!deps) return [];
  const on = !!deps.config()?.computerOn;
  const said = { off: "", linking: " (linking…)", connecting: " (connecting…)", on: "" }[status];
  const items: MenuItemConstructorOptions[] = [
    { label: `Let Jarvis control this Mac${said}`, type: "checkbox", checked: on || status === "linking", click: (i) => (i.checked ? turnOn(true) : turnOff()) },
  ];
  // Background commands go on with control off, so they are listed either way, each with its own Stop.
  const bg = running(commandsDir());
  if (bg.length) {
    const since = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    items.push({
      label: "Running for Jarvis",
      submenu: bg.map((b) => ({ label: `${short(b.command)} (since ${since(b.startedAt)})`, submenu: [{ label: "Stop", click: () => void stopFromMenu(b.id) }] })),
    });
  }
  if (!on) return items;
  const ax = systemPreferences.isTrustedAccessibilityClient(false);
  const rec = systemPreferences.getMediaAccessStatus("screen") === "granted";
  items.push(
    { label: ax ? "Using apps: allowed" : "Allow Jarvis to use apps…", enabled: !ax, click: () => void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") },
    { label: rec ? "Screenshots: allowed" : "Allow Jarvis to take screenshots…", enabled: !rec, click: () => void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") },
    { label: "What Jarvis Did on This Mac…", click: () => void shell.openPath(logFile()) },
  );
  return items;
}

/** `asked`: by its person, just now, so macOS may ask them whether Jarvis may use other apps. */
function turnOn(asked = false): void {
  const c = deps.config();
  if (!c) return;
  // macOS asks, at once and only once, whether Jarvis may use other apps, and lists it in System Settings →
  // Accessibility; until it is allowed there, Jarvis reads and presses nothing here (the helper says so).
  if (asked) systemPreferences.isTrustedAccessibilityClient(true);
  if (c.computer && openSecret(c.computer)) {
    if (!c.computerOn) deps.save({ ...c, computerOn: true });
    armStop();
    return connect();
  }
  const page = deps.page();
  if (!page) {
    note("Open Jarvis and sign in first, then turn this on.");
    return deps.refresh();
  }
  set("linking");
  void exec("/usr/sbin/scutil", ["--get", "ComputerName"])
    .then((r) => r.stdout.trim())
    .catch(() => "Mac")
    .then((name) => page.send("jd:linkComputer", name || "Mac"));
  clearTimeout(linking);
  linking = setTimeout(() => {
    if (status !== "linking") return;
    set("off");
    note("Jarvis did not answer. Open it and sign in; this needs a Jarvis recent enough to use a Mac.");
  }, LINK_MS);
}

/** The page's answer: this Mac's token, or why not. Only from Jarvis's window, only while it was asked. */
function linked(sender: WebContents, r: { token?: unknown; error?: unknown }): void {
  if (status !== "linking" || sender !== deps.page()) return;
  clearTimeout(linking);
  const c = deps.config();
  if (!c || !isMacToken(r?.token)) {
    set("off");
    return note(typeof r?.error === "string" && r.error ? r.error.slice(0, 200) : "Jarvis did not link this Mac.");
  }
  try {
    deps.save({ ...c, computer: sealSecret(r.token), computerOn: true });
  } catch (e) {
    set("off");
    return note(e instanceof Error ? e.message : String(e));
  }
  turnOn();
}

function turnOff(): void {
  const c = deps.config();
  if (c?.computerOn) deps.save({ ...c, computerOn: false });
  close();
  set("off");
}

/** Stop, from the banner or the shortcut: what runs ends, background commands too, and control is off until turned on again. */
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  let left: string[];
  try {
    stopCommands();
    stopBuilds();
    helper.restart();
    const ending = endBackground();
    // What was running answers that it was stopped before the socket closes, so Jarvis is not left waiting.
    for (let i = 0; i < 40 && busy; i++) await pause(50);
    left = await ending;
    turnOff();
  } finally {
    stopping = false;
  }
  note(`Stopped.${left.length ? ` These could not be ended: ${left.map((c) => `“${short(c)}”`).join(", ")}.` : ""} Jarvis can't use this Mac until you turn it on again in the menu bar.`);
}

function close(): void {
  clearTimeout(retry);
  clearInterval(ping);
  armStop();
  const s = socket;
  socket = null;
  s?.close();
}

/** The Stop shortcut is held while control is on, and while anything runs in the background for Jarvis, so it ends them with control off too. */
function armStop(): void {
  const want = !!deps.config()?.computerOn || running(commandsDir()).length > 0;
  if (want && !globalShortcut.isRegistered(STOP_SHORTCUT)) globalShortcut.register(STOP_SHORTCUT, () => void stop());
  if (!want && globalShortcut.isRegistered(STOP_SHORTCUT)) globalShortcut.unregister(STOP_SHORTCUT);
}

/**
 * This Mac's device was revoked in Jarvis (its socket closed with 4001, or a
 * report answered 401): its token goes and control is off; with no token
 * left, nothing could tell Jarvis how a background command ended, so they are
 * ended now, and its person is told.
 */
function revoked(): void {
  const now = deps.config();
  if (!now?.computer) return;
  deps.save({ ...now, computer: "", computerOn: false });
  close();
  set("off");
  const had = running(commandsDir()).length;
  void endBackground().then((left) => {
    markReported(commandsDir(), list(commandsDir()).filter((b) => b.end && !b.reported).map((b) => b.id));
    const ended = had ? ` What it ran in the background here ${left.length ? `was ended, but for ${left.map((c) => `“${short(c)}”`).join(", ")}` : "was ended"}.` : "";
    note(`This Mac was unlinked in Jarvis.${ended} Turn control on again to link it anew.`);
  });
}

function reconnectNow(): void {
  if (!deps.config()?.computerOn || status === "on") return;
  attempt = 0;
  connect();
}

function connect(): void {
  clearTimeout(retry);
  clearInterval(ping);
  const old = socket;
  socket = null;
  old?.close();
  const c = deps.config();
  const token = c?.computer ? openSecret(c.computer) : "";
  if (!c?.computerOn || !token) return set("off");
  set("connecting");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const a = deps.access();
  if (a) Object.assign(headers, { "CF-Access-Client-Id": a.id, "CF-Access-Client-Secret": a.secret });
  // Node's own WebSocket takes headers (undici), so the token never goes in the address.
  const ws = new WebSocket(eventsUrl(c.origin), { headers } as unknown as string[]);
  socket = ws;
  ws.onopen = () => {
    // What this Mac can do, which Jarvis needs before it sends a background command; then any end not yet reported.
    ws.send(helloOf());
    attempt = 0;
    set("on");
    held.clear();
    settle();
  };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") void take(ws, e.data);
  };
  ws.onclose = (e) => {
    if (socket !== ws) return;
    socket = null;
    clearInterval(ping);
    // 4001: this Mac's device was revoked in Jarvis.
    if (e.code === 4001) return revoked();
    if (!deps.config()?.computerOn) return set("off");
    set("connecting");
    retry = setTimeout(connect, backoff(attempt++));
  };
  ping = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send("ping");
  }, 25_000);
}

const STOPPED = "Its person pressed Stop on this Mac: Jarvis can't use it until they turn it on again.";

/** One message from Jarvis: only a request for this Mac is ours (alerts and the rest go by); none once Stop is pressed. */
async function take(ws: WebSocket, raw: string): Promise<void> {
  if (!raw.startsWith('{"type":"computer.do"')) return;
  // A build: got at once, what came of it later, by its own request.
  const b = readBuild(raw);
  if (b) {
    if (stopping) return;
    ws.send(gotOf(b.id));
    return build(b);
  }
  // A background command: beside what else Jarvis asks, never busy, since a poll may wait a minute.
  const p = readProcess(raw);
  if (p) {
    ws.send(gotOf(p.id));
    if (stopping) return ws.send(answerOf(p.id, false, STOPPED));
    return processReq(ws, p);
  }
  const r = readRequest(raw);
  if (!r) return;
  ws.send(gotOf(r.id));
  if (stopping) return ws.send(answerOf(r.id, false, STOPPED));
  if (busy) return ws.send(answerOf(r.id, false, "This Mac is busy with something else Jarvis asked: try again in a moment."));
  busy = true;
  working(true);
  let out: { ok: boolean; text: string; image?: string | null };
  try {
    out = await handle(r);
  } catch (e) {
    out = { ok: false, text: e instanceof Error ? e.message : String(e) };
  }
  log(r, out.ok, out.text);
  busy = false;
  working(false);
  if (ws.readyState === WebSocket.OPEN) ws.send(answerOf(r.id, out.ok, out.text, out.image ?? null));
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What an act says back: that it was done, and in which app, or why not. */
function said(a: { ok: boolean; text?: string; app?: string }): { ok: boolean; text: string } {
  return a.ok ? { ok: true, text: a.text ?? (a.app ? `Done in ${a.app}.` : "Done.") } : { ok: false, text: a.text ?? "It did not work." };
}

/** The apps installed where apps are kept, by name: for an app asked for by a name a little off. */
function installedApps(): string[] {
  const dirs = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", join(homedir(), "Applications")];
  return dirs.flatMap((d) => {
    try {
      return readdirSync(d).filter((f) => f.endsWith(".app")).map((f) => f.slice(0, -4));
    } catch {
      return [];
    }
  });
}

const openBehind = (args: string[]) => exec("/usr/bin/open", ["-g", ...args]).then(() => true, () => false);

/** An app opened behind what is in use, by its name as people say it ("ChatPad" opens Chat Pad); else the names near it. */
async function openApp(asked: string): Promise<{ ok: boolean; text: string }> {
  let name = asked;
  if (!(await openBehind(["-a", name]))) {
    const near = nearApps(asked, installedApps());
    const same = near.find((n) => plainName(n) === plainName(asked));
    if (!same || !(await openBehind(["-a", same]))) {
      return { ok: false, text: `No app called ${asked} on this Mac.${near.length ? ` Apps with a name like it: ${near.join(", ")}.` : ""}` };
    }
    name = same;
  }
  await pause(700);
  return { ok: true, text: `${name} is open, behind what is in use: look at it by its name.` };
}

async function handle(r: ComputerRequest): Promise<{ ok: boolean; text: string; image?: string | null }> {
  if (r.op === "run") {
    const ms = Math.max(1000, r.ms - MARGIN_MS);
    const ran = await runCommand(r.text ?? "", ms);
    const how = ranHow(ran, ms);
    return { ok: ran.code === 0, text: `${how}\n${ran.out}` };
  }
  // A locked Mac shows only its lock screen: nothing on it is read or used, though commands still run.
  if ((await helper.ask("front")).bundle === LOCKED_APP) {
    return { ok: false, text: "This Mac is locked: its apps cannot be seen or used until someone unlocks it. Commands still run." };
  }
  // Each app is used where it is, behind the one its person works in or not: nothing comes to the front unless they say so.
  if (r.op === "look") {
    const read = await helper.ask("read", { max: 6000, name: r.text ?? "" });
    if (!read.ok) return { ok: false, text: read.text ?? "It could not be read." };
    // A picture of that app's own window, never of the screen: what is in front of it is someone else's.
    const window = typeof read.window === "number" ? read.window : null;
    const image = r.picture && window ? await screenshot(window) : null;
    const missing = !r.picture || image
      ? ""
      : window
        ? "\n(No screenshot: Jarvis is not allowed Screen Recording on this Mac.)"
        : "\n(No screenshot: its window is not on this screen, minimized or on another desktop.)";
    return { ok: true, text: `${read.text ?? ""}${missing}`, image };
  }
  const deny = REFUSED_APPS;
  switch (r.act) {
    case "open": {
      const o = r.text ? mayOpen(r.text) : null;
      if (!o) return { ok: false, text: "Only an app, by its name, or a web address is opened: never a file." };
      if ("app" in o) return openApp(o.app);
      if (!(await openBehind([o.url]))) return { ok: false, text: "It could not be opened." };
      await pause(700);
      return { ok: true, text: "Opened in the browser, behind what is in use: look at it by its name." };
    }
    case "front":
      return said(await helper.ask("activate"));
    case "press":
      return said(await helper.ask("press", { n: r.element, deny }));
    case "type":
      return said(await helper.ask("type", { text: r.text ?? "", n: r.element, deny }));
    case "key": {
      const k = r.text ? keyCombo(r.text) : null;
      if (!k) return { ok: false, text: "Not a key this Mac knows (like cmd+t), or it is the Stop shortcut." };
      return said(await helper.ask("key", { key: k.key, mods: k.mods, deny }));
    }
    case "scroll":
      return said(await helper.ask("scroll", { n: r.element, dir: r.text === "up" ? "up" : "down" }));
    default:
      return { ok: false, text: "Nothing to do." };
  }
}

/**
 * Kept from sleeping while a build works, for half an hour after a round (for
 * the job's answer), and while a background command runs. A laptop whose lid
 * closes sleeps all the same, and what runs pauses with it.
 */
function keepAwake(): void {
  clearTimeout(awakeTail);
  const tail = awakeUntil - Date.now();
  const on = building || tail > 0 || running(commandsDir()).length > 0;
  if (on && awake === null) awake = powerSaveBlocker.start("prevent-app-suspension");
  if (!on && awake !== null) {
    powerSaveBlocker.stop(awake);
    awake = null;
  }
  if (tail > 0) awakeTail = setTimeout(keepAwake, tail);
}

/** A background command Jarvis asked about (src/background.ts): answered on the socket it came on, while that is open. */
async function processReq(ws: WebSocket, p: ProcessRequest): Promise<void> {
  let out: { ok: boolean; text: string };
  try {
    out = await background(p);
  } catch (e) {
    out = { ok: false, text: e instanceof Error ? e.message : String(e) };
  }
  logLine(p.act === "start" ? `run in the background as ${p.handle}: ${p.text}` : `${p.act} ${p.handle}`, out.ok, out.text);
  if (ws.readyState === WebSocket.OPEN) ws.send(answerOf(p.id, out.ok, out.text));
}

async function background(p: ProcessRequest): Promise<{ ok: boolean; text: string }> {
  const dir = commandsDir();
  const none = { ok: false, text: "This Mac has no background command by that handle." };
  if (p.act === "start") {
    check(dir);
    const why = mayStart(list(dir), p.text ?? "");
    if (why) return { ok: false, text: why };
    startBackground(dir, p.handle, p.text ?? "");
    note(`Jarvis started “${short(p.text ?? "")}” in the background.`);
    backgroundChanged();
    return { ok: true, text: "Started." };
  }
  if (p.act === "poll") {
    const said = await pollOf(dir, p.handle, Math.max(0, p.ms - POLL_MARGIN_MS));
    backgroundChanged();
    return said === null ? none : { ok: true, text: said };
  }
  const r = await stopOne(dir, p.handle, "asked");
  backgroundChanged();
  if (r === "none") return none;
  return { ok: r !== "failed", text: { ended: "Ended.", already: "Had already ended.", failed: "Could not end it." }[r] };
}

/** One stopped from the menu. */
async function stopFromMenu(id: string): Promise<void> {
  const r = await stopOne(commandsDir(), id, "stopped");
  backgroundChanged();
  if (r === "failed") note("It could not be ended.");
}

/** Every background command ended (Stop, a revoked Mac, quitting): the commands of those that could not be. */
export async function endBackground(): Promise<string[]> {
  if (!deps) return [];
  try {
    return (await stopAll(commandsDir(), "stopped")).map((b) => b.command);
  } finally {
    backgroundChanged();
  }
}

/** How many background commands run, for quitting to ask about. */
export const backgroundRunning = (): number => (deps ? running(commandsDir()).length : 0);

/** Looked at while any run: one that ended is said and reported, one out of time ended. */
function sweep(): void {
  try {
    if (check(commandsDir()).length) backgroundChanged();
    // One a poll found ended is said by that poll; a report the network lost goes again.
    else settle();
  } catch (e) {
    logLine("look at the background commands", false, e instanceof Error ? e.message : String(e));
  }
}

/** After anything that may change what runs in the background: ends said and reported, watched while any run, kept awake, the mark and the menu. */
function backgroundChanged(): void {
  settle();
  const n = running(commandsDir()).length;
  if (n && !watch) watch = setInterval(sweep, CHECK_MS);
  if (!n && watch) {
    clearInterval(watch);
    watch = undefined;
  }
  keepAwake();
  armStop();
  mark();
  deps.refresh();
}

/** Each one that ended and Jarvis has not taken yet: a notification once (no output; none for one stopped here or as Jarvis asked), and its report. */
function settle(): void {
  for (const b of list(commandsDir())) {
    if (!b.end || b.reported) continue;
    if (!told.has(b.id)) {
      told.add(b.id);
      if (b.end.how !== "stopped" && b.end.how !== "asked") note(`“${short(b.command)}”, run in the background, ended after ${spanOf(b.end.at - b.startedAt)}: ${endWords(b.end)}.`);
    }
    if (!held.has(b.id)) void report({ ...b, end: b.end });
  }
}

/**
 * How one ended, to Jarvis, as this Mac. Reported once Jarvis took it or never
 * will (reportAnswer); a 401 is this Mac revoked. With no answer (the
 * network) it is sent again while any run, on connecting and at launch; told
 * to try again (over its allowance, outside its hours), only on connecting and
 * at launch. With no token at all (the address changed) it never can be: a new
 * link is another device.
 */
async function report(b: Ended): Promise<void> {
  if (sending.has(b.id)) return;
  if (!deps.config()?.computer) return markReported(commandsDir(), [b.id]);
  sending.add(b.id);
  try {
    const res = await toJarvis(commandUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(reportOf(b)) });
    const answer = res ? reportAnswer(res.status) : "again";
    if (answer === "taken") markReported(commandsDir(), [b.id]);
    if (answer === "revoked") revoked();
    if (answer === "again" && res) held.add(b.id);
  } finally {
    sending.delete(b.id);
  }
}

/**
 * A build its person's tap in Jarvis began (src/build.ts): a round run here,
 * or what it made sent back, beside what else Jarvis asks, one at a time,
 * with the banner up and the Mac kept from sleeping; Jarvis told every ten
 * minutes that it still works, and then what came of it.
 */
async function build(b: BuildRequest): Promise<void> {
  if ("stop" in b) {
    if (building) stopBuilds();
    return;
  }
  const round = "round" in b ? b.round : 1;
  const no = (why: string) => ("finish" in b ? say(b.id, { state: "done", files: [], left: [{ name: "everything", why }], path: "" }) : say(b.id, { state: "said", round, said: why, how: "busy" }));
  if (building) return no("This Mac is already working on a build for Jarvis: one at a time.");
  if (process.platform !== "darwin") return no("Claude Code builds are only on a Mac.");
  building = true;
  working(true);
  keepAwake();
  let paused = 0;
  const beat = setInterval(() => void say(b.id, paused > Date.now() ? { state: "paused", until: paused } : { state: "working" }), BEAT_MS);
  const where = { claude: findClaude(homedir()), home: homedir(), temp: app.getPath("temp") };
  try {
    if ("finish" in b) {
      const c = await collect(b, where);
      const sent: string[] = [];
      for (const f of c.files) {
        if (await sendFile(b.id, f.name, f.path)) sent.push(f.name);
        else c.left.push({ name: f.name, why: "it could not be sent" });
      }
      await tidyUp(c);
      logLine(`send back “${b.name}”`, sent.length > 0, sent.join(", ") || "nothing");
      await say(b.id, { state: "done", files: sent, left: c.left, path: c.path });
      return;
    }
    const source = "start" in b && b.start.repo ? await fetchSource(b.id) : null;
    if ("start" in b && b.start.repo && !source) return void (await say(b.id, { state: "said", round, said: "Not begun: the repository's files could not be fetched from Jarvis.", how: "error" }));
    const r = await runRound(b, where, (until) => {
      paused = until;
      void say(b.id, { state: "paused", until });
    }, source);
    logLine(`build “${b.name}” with Claude Code, round ${round}`, r.how === "turn", r.said);
    await say(b.id, r.how === "stopped" ? { state: "stopped" } : { state: "said", round, said: r.said, how: r.how });
  } catch (e) {
    await say(b.id, "finish" in b ? { state: "done", files: [], left: [{ name: "everything", why: e instanceof Error ? e.message : String(e) }], path: "" } : { state: "said", round, said: e instanceof Error ? e.message : String(e), how: "error" });
  } finally {
    clearInterval(beat);
    building = false;
    awakeUntil = Date.now() + 30 * 60_000;
    keepAwake();
    working(false);
  }
}

/** This Mac's headers for Jarvis: its token, and the Access ones; null while it is not linked. */
function asThisMac(): { origin: string; headers: Record<string, string> } | null {
  const c = deps.config();
  const token = c?.computer ? openSecret(c.computer) : "";
  if (!c || !token) return null;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const a = deps.access();
  if (a) Object.assign(headers, { "CF-Access-Client-Id": a.id, "CF-Access-Client-Secret": a.secret });
  return { origin: c.origin, headers };
}

/** A request to Jarvis as this Mac, tried again a few times if the network fails: whether it was taken. A refusal for good (its job gone, say) is not tried again. */
async function toJarvis(url: (origin: string) => string, init: { method: string; headers?: Record<string, string>; body?: string | Uint8Array }): Promise<Response | null> {
  const me = asThisMac();
  if (!me) return null;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url(me.origin), { method: init.method, headers: { ...me.headers, ...init.headers }, ...(init.body === undefined ? {} : { body: init.body as BodyInit }) });
      if (res.status < 500) return res;
    } catch {
      // the network; again in a moment
    }
    await pause(backoff(i + 1));
  }
  return null;
}

/** What this Mac says of a build (jarvis-voice-agent routes/computer.ts). */
async function say(id: string, report: Record<string, unknown>): Promise<void> {
  await toJarvis(buildUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, ...report }) });
}

/** One file of what it made, to the job's folder. */
async function sendFile(id: string, name: string, path: string): Promise<boolean> {
  const body = new Uint8Array(readFileSync(path));
  const res = await toJarvis((o) => buildFileUrl(o, id, name), { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
  return res?.ok === true;
}

/** On a repository, its files to begin from, as Jarvis has them for that build. */
async function fetchSource(id: string): Promise<Buffer | null> {
  const res = await toJarvis((o) => buildSourceUrl(o, id), { method: "GET" });
  return res?.ok ? Buffer.from(await res.arrayBuffer()) : null;
}

/** The tray icon's mark: while Jarvis works here, in the foreground or the background. */
function mark(): void {
  deps.working(busy || building || running(commandsDir()).length > 0);
}

/** The banner while Jarvis works here in the foreground, left out of screenshots, with Stop; and the tray icon's mark. */
function working(on: boolean): void {
  // A build keeps them up until it is over, whatever else comes and goes meanwhile.
  on = on || building;
  mark();
  clearTimeout(bannerTimer);
  if (!on) {
    bannerTimer = setTimeout(() => banner?.hide(), 1500);
    return;
  }
  if (!banner || banner.isDestroyed()) banner = makeBanner();
  banner.showInactive();
}

function makeBanner(): BrowserWindow {
  const area = screen.getPrimaryDisplay().workArea;
  const width = 380;
  const w = new BrowserWindow({
    width,
    height: 44,
    x: Math.round(area.x + (area.width - width) / 2),
    y: area.y + 8,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: true,
    roundedCorners: true,
    webPreferences: { preload: join(__dirname, "banner-preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  w.setAlwaysOnTop(true, "screen-saver");
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  w.setContentProtection(true);
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  w.webContents.on("will-navigate", (e) => e.preventDefault());
  void w.loadFile(join(app.getAppPath(), "setup", "banner.html"));
  return w;
}
