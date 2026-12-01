import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { capOutput, MAX_TEXT } from "./rules.ts";

/**
 * A command Jarvis runs on this Mac for its person (src/computer.ts): in their
 * login shell, in their home folder, as them. It has no keyboard (stdin is
 * closed), so nothing can wait to be typed into, a password above all. It runs
 * in its own process group, so a time limit or Stop ends everything it
 * started on this Mac, unless something detached itself; what it started on
 * another machine (over ssh with no terminal) goes on there (ranHow says so).
 * No Electron here: Node tests it.
 */

export interface Ran {
  /** Its exit code; null when it was ended. */
  code: number | null;
  /** Its output and errors as they came, cut to their start and end. */
  out: string;
  timedOut: boolean;
  stopped: boolean;
}

/**
 * How a command ended, in words. Ending one ends what runs on this Mac (its
 * process group); a command over ssh with no terminal goes on at the other
 * end, as does anything that detached itself, so it is checked before it runs again.
 */
export function ranHow(ran: Pick<Ran, "code" | "timedOut" | "stopped">, ms: number): string {
  const elsewhere = "what it ran on this Mac was ended, but what it started on another machine (over ssh, say) or what detached itself may still be running: check before running it again.";
  if (ran.stopped) return `Stopped on the Mac: ${elsewhere}`;
  if (ran.timedOut) return `Out of time after ${Math.round(ms / 1000)} s: ${elsewhere}`;
  return `Exit code ${ran.code}.`;
}

const running = new Set<ChildProcess>();
const stopped = new WeakSet<ChildProcess>();

function end(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // already gone
  }
}

export function runCommand(command: string, ms: number, shell = "/bin/zsh"): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(shell, ["-lc", command], { cwd: homedir(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    // The start, and the latest of what follows: enough to cut from, never all of a flood.
    let head = "";
    let tail = "";
    const take = (b: Buffer) => {
      const s = b.toString("utf8");
      if (head.length < MAX_TEXT) head += s;
      else tail = (tail + s).slice(-MAX_TEXT);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      end(child);
    }, ms);
    const done = (code: number | null) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ code, out: capOutput(head + tail), timedOut, stopped: stopped.has(child) });
    };
    child.on("error", (e) => {
      take(Buffer.from(`${e.message}\n`));
      done(null);
    });
    child.on("close", (code) => done(code));
  });
}

/** Stop: every command Jarvis started here ends now. */
export function stopCommands(): void {
  for (const c of running) {
    stopped.add(c);
    end(c);
  }
}
