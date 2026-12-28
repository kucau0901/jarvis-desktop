import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { check, endGroup, isOurs, list, markReported, pollOf, prune, running, startBackground, stopAll, stopOne } from "../src/background.ts";

// A Mac's shell: Windows has no control of the computer, nor zsh (CI builds there too).
const mac = { skip: process.platform !== "darwin" };

// npm test runs from the repository, where src/ is.
const src = pathToFileURL(join(process.cwd(), "src", "background.ts")).href;
const folder = () => mkdtempSync(join(tmpdir(), "jarvis-bg-"));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `f` holds, 10 s at most. */
async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (f()) return;
    await pause(100);
  }
  assert.fail("it never happened");
}

/** Whether anything runs whose command line has `pattern` (pgrep's own does not match it). */
const left = (pattern: string) => spawnSync("/usr/bin/pgrep", ["-f", pattern]).status === 0;

/** How many `sleep <seconds>` run: the sleeps themselves, not the shells whose command lines name them. */
const sleeps = (seconds: string) => (spawnSync("/usr/bin/pgrep", ["-f", `^sleep ${seconds}$`], { encoding: "utf8" }).stdout.match(/\d+/g) ?? []).length;

test("its output goes to its own log, 0600, and its exit code to its exit file", mac, async () => {
  // A folder not made yet, so its 0700 is startBackground's own.
  const top = folder();
  const dir = join(top, "commands");
  try {
    const b = startBackground(dir, "c000000000001", "echo out; echo err >&2; exit 3");
    assert.equal(b.reported, false);
    await until(() => existsSync(join(dir, "c000000000001.exit")));
    assert.equal(readFileSync(join(dir, "c000000000001.log"), "utf8"), "out\nerr\n");
    assert.equal(statSync(join(dir, "c000000000001.log")).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "manifest.json")).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const ended = check(dir);
    assert.deepEqual(ended.map((x) => [x.id, x.end?.how, x.end?.code]), [["c000000000001", "exit", 3]]);
    // Recorded once: looking again finds nothing new.
    assert.deepEqual(check(dir), []);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("one found ended late (the app closed, the Mac asleep) ended when its exit file was written, not when it was found", mac, async () => {
  const dir = folder();
  try {
    const b = startBackground(dir, "c00000000000e", "true");
    await until(() => existsSync(join(dir, "c00000000000e.exit")));
    const written = statSync(join(dir, "c00000000000e.exit")).mtimeMs;
    const ended = check(dir, Date.now() + 9 * 3_600_000);
    assert.equal(ended[0]?.end?.how, "exit");
    assert.ok(Math.abs((ended[0]?.end?.at ?? 0) - written) < 1000);
    assert.ok((ended[0]?.end?.at ?? 0) - b.startedAt < 10_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("it outlives what started it: the starter exits, the command finishes and says how", mac, async () => {
  const dir = folder();
  try {
    const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", `const b = await import(${JSON.stringify(src)}); b.startBackground(${JSON.stringify(dir)}, "c000000000002", "sleep 1; echo finished; exit 7");`], { encoding: "utf8", timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    // The starter is gone; what it started is not, and is in the manifest a new process reads.
    assert.equal(running(dir).length, 1);
    await until(() => existsSync(join(dir, "c000000000002.exit")));
    assert.match(readFileSync(join(dir, "c000000000002.log"), "utf8"), /finished/);
    assert.equal(check(dir)[0]?.end?.code, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one ended from outside, with no exit file, is lost", mac, async () => {
  const dir = folder();
  try {
    const b = startBackground(dir, "c000000000003", "sleep 30");
    await pause(200);
    process.kill(-b.pid, "SIGKILL");
    let ended: ReturnType<typeof check> = [];
    await until(() => (ended = check(dir)).length > 0);
    assert.deepEqual([ended[0]?.end?.how, ended[0]?.end?.code], ["lost", null]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pid that is not the command's is not ours, so nothing ends it", mac, async () => {
  const dir = folder();
  try {
    assert.equal(isOurs(dir, process.pid, "c000000000004"), false);
    const b = startBackground(dir, "c000000000004", "sleep 30");
    assert.equal(isOurs(dir, b.pid, "c000000000004"), true);
    assert.equal(isOurs(dir, b.pid, "c000000000005"), false);
    // The manifest names a live group whose leader is another process (its pid reused): seen as lost, and left alone.
    const other = spawn("/bin/sleep", ["34.5"], { detached: true, stdio: "ignore" });
    try {
      await until(() => left("sleep 3[4].5"));
      writeFileSync(join(dir, "manifest.json"), JSON.stringify([...list(dir), { id: "c000000000005", pid: other.pid, command: "x", startedAt: Date.now(), reported: false }]));
      const ended = check(dir);
      assert.deepEqual(ended.map((x) => [x.id, x.end?.how]), [["c000000000005", "lost"]]);
      await pause(300);
      assert.equal(left("sleep 3[4].5"), true);
    } finally {
      other.kill("SIGKILL");
    }
    assert.ok(await endGroup(b.pid));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("out of time, its whole group is ended, what it put in the background too, SIGTERM first", mac, async () => {
  const dir = folder();
  try {
    startBackground(dir, "c000000000006", "trap 'echo got TERM; exit 143' TERM; sleep 32.5 & sleep 32.5 & wait");
    // Both sleeps, so the trap is set: the shells' own command lines name them before their login shell has run it.
    await until(() => sleeps("32\\.5") === 2);
    const ended = check(dir, Date.now() + 7 * 3_600_000);
    assert.deepEqual(ended.map((x) => x.end?.how), ["cap"]);
    await until(() => !left("sleep 3[2].5"));
    await until(() => /got TERM/.test(readFileSync(join(dir, "c000000000006.log"), "utf8")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a poll returns as soon as it ends, or after its wait, with the end of its log", mac, async () => {
  const dir = folder();
  try {
    startBackground(dir, "c000000000007", "echo begun; sleep 0.5; echo done");
    let t = Date.now();
    const quick = await pollOf(dir, "c000000000007", 8_000);
    assert.ok(Date.now() - t < 5_000);
    assert.match(String(quick), /^Ended .*exit code 0\.\nbegun\ndone/);
    startBackground(dir, "c000000000008", "echo waiting; sleep 30");
    t = Date.now();
    const slow = await pollOf(dir, "c000000000008", 1_200);
    assert.ok(Date.now() - t >= 1_000);
    assert.match(String(slow), /^Still running, for \d+ s\.\nwaiting/);
    assert.equal(await pollOf(dir, "c0000000000ff", 0), null);
    assert.equal(await stopOne(dir, "c000000000008", "asked"), "ended");
    assert.equal(await stopOne(dir, "c000000000008", "asked"), "already");
    assert.equal(await stopOne(dir, "c0000000000ff", "asked"), "none");
    assert.match(String(await pollOf(dir, "c000000000008", 0)), /stopped as Jarvis asked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopping all ends every one, records how, and lists none it could not end", mac, async () => {
  const dir = folder();
  try {
    startBackground(dir, "c000000000009", "sleep 33.5");
    startBackground(dir, "c00000000000a", "sleep 33.5 & sleep 33.5; wait");
    await until(() => left("sleep 3[3].5"));
    assert.deepEqual(await stopAll(dir, "stopped"), []);
    assert.equal(left("sleep 3[3].5"), false);
    assert.deepEqual(list(dir).map((b) => b.end?.how), ["stopped", "stopped"]);
    assert.deepEqual(running(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("those reported go a week after they ended, with their logs; the rest stay", mac, async () => {
  const dir = folder();
  try {
    startBackground(dir, "c00000000000b", "true");
    startBackground(dir, "c00000000000c", "true");
    await until(() => existsSync(join(dir, "c00000000000b.exit")) && existsSync(join(dir, "c00000000000c.exit")));
    check(dir);
    markReported(dir, ["c00000000000b"]);
    prune(dir, Date.now() + 8 * 24 * 3_600_000);
    assert.deepEqual(list(dir).map((b) => b.id), ["c00000000000c"]);
    assert.equal(existsSync(join(dir, "c00000000000b.log")), false);
    assert.equal(existsSync(join(dir, "c00000000000b.exit")), false);
    assert.equal(existsSync(join(dir, "c00000000000c.log")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the manifest survives a reload: a new process reads what was started", mac, async () => {
  const dir = folder();
  try {
    const b = startBackground(dir, "c00000000000d", "sleep 30");
    const out = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", `const b = await import(${JSON.stringify(src)}); b.check(${JSON.stringify(dir)}); console.log(JSON.stringify(b.running(${JSON.stringify(dir)})));`], { encoding: "utf8" });
    const seen = JSON.parse(out) as { id: string; pid: number; command: string }[];
    assert.deepEqual(seen.map((x) => [x.id, x.pid, x.command]), [["c00000000000d", b.pid, "sleep 30"]]);
    // A manifest that cannot be read is no list, not a crash.
    writeFileSync(join(dir, "manifest.json"), "{not json");
    assert.deepEqual(list(dir), []);
    assert.ok(await endGroup(b.pid));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
