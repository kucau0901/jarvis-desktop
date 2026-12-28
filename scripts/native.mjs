// Builds the Swift helper (native/jarvis-control.swift) into build/native/jarvis-control, for Apple
// silicon as the app is, which the app is packaged with (package.json build.mac.extraResources).
// Nothing on Windows or Linux: there the app has no control of the computer.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

if (process.platform !== "darwin") process.exit(0);
const out = join(import.meta.dirname, "..", "build", "native");
const src = join(import.meta.dirname, "..", "native", "jarvis-control.swift");
mkdirSync(out, { recursive: true });
execFileSync("xcrun", ["swiftc", "-O", "-target", "arm64-apple-macos13", src, "-o", join(out, "jarvis-control")], { stdio: "inherit" });
