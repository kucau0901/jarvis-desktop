import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { capOutput, endOf, HANDLE, pruneOf, stateLine, TERM_MS, type Background, type EndHow } from "./rules.ts";

/**
 * Commands Jarvis runs on this Mac in the background (src/computer.ts), kept
 * in a folder of the app's (userData/commands). Each runs in its person's
 * login shell, in their home folder, as them, with no keyboard, as run.ts's
 * do, in its own process group; but it writes to a log file of its own (0600),
 * not to a pipe, and a wrapper writes its exit code to an exit file, so it
 * goes on, and its end is known, even when the app quits. A manifest in the
 * folder lists them, and the app reconciles it at launch: what ended while it
 * was closed is found by its exit file, or is lost. A pid is ended only while
 * it is still the command's own (isOurs), never a process that took its
 * number. No Electron here: Node tests it.
 */

const MANIFEST = "manifest.json";
/** How much of the end of a log a poll reads. */
const TAIL_BYTES = 64 * 1024;

/** The wrapper: the command in a login shell, then its exit code to the exit file, whole or not at all. */
const WRAP = 'zsh -lc "$1"; c=$?; echo $c > "$2.tmp" && mv "$2.tmp" "$2"';

const logOf = (dir: string, id: string) => join(dir, `${id}.log`);
const exitPathOf = (dir: string, id: string) => join(dir, `${id}.exit`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isBackground(v: unknown): v is Background {
  const b = v as Partial<Background> | null;
  return !!b && typeof b.id === "string" && HANDLE.test(b.id) && Number.isInteger(b.pid) && typeof b.command === "string" && typeof b.startedAt === "number" && typeof b.reported === "boolean";
}

/** What the manifest lists; none when there is none, or it cannot be read. */
export function list(dir: string): Background[] {
  try {
    const all: unknown = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
    return Array.isArray(all) ? all.filter(isBackground) : [];
  } catch {
    return [];
  }
}

/** The manifest, written whole, 0600, by a rename. */
function save(dir: string, all: readonly Background[]): void {
  const tmp = join(dir, `${MANIFEST}.tmp`);
  writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  renameSync(tmp, join(dir, MANIFEST));
}

/** Those still running. */
export const running = (dir: string): Background[] => list(dir).filter((b) => !b.end);

/** Start one, under Jarvis's handle: its output to its log, its exit code to its exit file. */
export function startBackground(dir: string, id: string, command: string): Background {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(logOf(dir, id), "a", 0o600);
  let pid: number | undefined;
  try {
    const child = spawn("/bin/zsh", ["-c", WRAP, "jarvis", command, exitPathOf(dir, id)], { cwd: homedir(), detached: true, stdio: ["ignore", fd, fd] });
    child.on("error", () => {});
    child.unref();
    pid = child.pid;
  } finally {
    closeSync(fd);
  }
  if (!pid) throw new Error("It could not be started.");
  const b: Background = { id, pid, command, startedAt: Date.now(), reported: false };
  save(dir, [...list(dir), b]);
  return b;
}

/** Whether its process group has anything left. */
function alive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether `pid` is still that command's wrapper, by its command line, which names its exit file: after a restart a pid may be another process's. */
export function isOurs(dir: string, pid: number, id: string): boolean {
  try {
    return execFileSync("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes(exitPathOf(dir, id));
  } catch {
    return false;
  }
}

/** Its exit code, from its exit file; null while there is none. */
function exitCodeOf(dir: string, id: string): number | null {
  try {
    const t = readFileSync(exitPathOf(dir, id), "utf8").trim();
    const n = Number(t);
    return /^\d{1,3}$/.test(t) && n <= 255 ? n : null;
  } catch {
    return null;
  }
}

/** When its exit file was written, which is when it ended, though the app may have been closed or the Mac asleep then: `now` if that cannot be read. */
function exitedAt(dir: string, id: string, now: number): number {
  try {
    return Math.min(now, Math.floor(statSync(exitPathOf(dir, id)).mtimeMs));
  } catch {
    return now;
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** SIGTERM to its whole group, then SIGKILL if anything is left after TERM_MS: whether it is gone. */
export async function endGroup(pid: number): Promise<boolean> {
  for (const [signal, wait] of [["SIGTERM", TERM_MS], ["SIGKILL", 1000]] as const) {
    try {
      process.kill(-pid, signal);
    } catch {
      return !alive(pid);
    }
    for (let t = 0; t < wait && alive(pid); t += 100) await pause(100);
    if (!alive(pid)) return true;
  }
  return false;
}

/** Look at each still running, and record those that ended; one out of time or of log is ended. Those that just ended. */
export function check(dir: string, now = Date.now()): Background[] {
  const all = list(dir);
  const ended: Background[] = [];
  for (const b of all) {
    if (b.end) continue;
    let exitCode = exitCodeOf(dir, b.id);
    const live = exitCode === null && alive(b.pid);
    // Its group gone: its exit file may have come between the two looks, and then it is not lost.
    if (exitCode === null && !live) exitCode = exitCodeOf(dir, b.id);
    const e = endOf(b, { exitCode, alive: live, ours: live && isOurs(dir, b.pid, b.id), logBytes: sizeOf(logOf(dir, b.id)) }, now);
    if (!e) continue;
    b.end = { at: e.how === "exit" ? exitedAt(dir, b.id, now) : now, ...e };
    ended.push(b);
  }
  if (ended.length) save(dir, all);
  for (const b of ended) if (b.end?.how === "cap") void endGroup(b.pid);
  return ended;
}

/** Jarvis was told how it ended, or never can be. */
export function markReported(dir: string, ids: readonly string[]): void {
  const all = list(dir);
  if (!all.some((b) => ids.includes(b.id) && !b.reported)) return;
  save(dir, all.map((b) => (ids.includes(b.id) ? { ...b, reported: true } : b)));
}

/** The end of its log: its last TAIL_BYTES, cut to what an answer holds. */
function tailOf(dir: string, id: string): string {
  const path = logOf(dir, id);
  const size = sizeOf(path);
  if (!size) return "";
  const n = Math.min(size, TAIL_BYTES);
  const buf = Buffer.alloc(n);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, n, size - n);
  } finally {
    closeSync(fd);
  }
  return capOutput(buf.toString("utf8"));
}

/** How one goes: waited for until it ends or `waitMs` passes, then where it is and the end of its log. Null for a handle this Mac does not have. */
export async function pollOf(dir: string, id: string, waitMs: number): Promise<string | null> {
  const until = Date.now() + waitMs;
  for (;;) {
    check(dir);
    const b = list(dir).find((x) => x.id === id);
    if (!b) return null;
    if (b.end || Date.now() >= until) {
      const out = tailOf(dir, id);
      return `${stateLine(b, Date.now())}\n${out || "(It has printed nothing.)"}`;
    }
    await pause(Math.min(1000, Math.max(0, until - Date.now())));
  }
}

/** Record how they were ended, then end them (each just checked to be still its own): those whose group could not be ended. */
async function stopThese(dir: string, ids: readonly string[], how: Extract<EndHow, "stopped" | "asked">): Promise<Background[]> {
  const now = Date.now();
  const all = list(dir);
  const these = all.filter((b) => !b.end && ids.includes(b.id));
  for (const b of these) b.end = { at: now, how, code: null };
  if (these.length) save(dir, all);
  const gone = await Promise.all(these.map((b) => endGroup(b.pid)));
  return these.filter((_, i) => !gone[i]);
}

/** Stop one: "ended", "already" over, "failed" to end, or "none" here by that handle. */
export async function stopOne(dir: string, id: string, how: Extract<EndHow, "stopped" | "asked">): Promise<"ended" | "already" | "failed" | "none"> {
  check(dir);
  const b = list(dir).find((x) => x.id === id);
  if (!b) return "none";
  if (b.end) return "already";
  return (await stopThese(dir, [id], how)).length ? "failed" : "ended";
}

/** Stop every one running: those that could not be ended. */
export async function stopAll(dir: string, how: Extract<EndHow, "stopped" | "asked">): Promise<Background[]> {
  check(dir);
  return stopThese(dir, running(dir).map((b) => b.id), how);
}

/** Those ended and reported a week ago go, their logs and exit files with them. */
export function prune(dir: string, now = Date.now()): void {
  const p = pruneOf(list(dir), now);
  if (!p.gone.length) return;
  save(dir, p.keep);
  for (const id of p.gone) for (const f of [logOf(dir, id), exitPathOf(dir, id)]) rmSync(f, { force: true });
}
