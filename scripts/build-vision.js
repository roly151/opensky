const { execFileSync } = require("node:child_process");
const { mkdirSync } = require("node:fs");
const { join } = require("node:path");

if (process.platform === "darwin") {
  const cpu = process.arch === "x64" ? "x86_64" : process.arch;
  const folder = join(__dirname, "../vendor/vision/mac-" + process.arch);
  mkdirSync(folder, { recursive: true });
  execFileSync(
    "/usr/bin/xcrun",
    [
      "swiftc",
      "-O",
      "-target",
      cpu + "-apple-macosx13.0",
      join(__dirname, "vision.swift"),
      "-o",
      join(folder, "opensky-vision"),
    ],
    { stdio: "inherit" },
  );
}
