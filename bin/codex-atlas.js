#!/usr/bin/env node
import("../dist/cli.js").catch((err) => {
  console.error("Failed to start codex-atlas:", err);
  process.exit(1);
});
