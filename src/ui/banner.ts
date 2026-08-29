import boxen from "boxen";
import { title, subtle, accent } from "./theme.js";

const TAGLINES = [
  "Your Codex activity, unified.",
  "Every Codex session, commit, and streak — in one place.",
  "The command center for how you actually code with Codex.",
  "Tracks your Codex usage so you don't have to.",
];

export function renderBanner(version: string): string {
  const art = title("codex-atlas");
  const subtitle = subtle(TAGLINES[Math.floor(Math.random() * TAGLINES.length)]!);
  return boxen(`${art}\n${subtitle}`, {
    padding: 1,
    margin: { top: 0, bottom: 1, left: 0, right: 0 },
    borderStyle: "round",
    borderColor: "magenta",
    title: `${accent("v" + version)}`,
    titleAlignment: "right",
  });
}

export function renderBox(content: string, options?: { title?: string; color?: string }): string {
  return boxen(content, {
    padding: 1,
    margin: { top: 0, bottom: 1, left: 0, right: 0 },
    borderStyle: "round",
    borderColor: (options?.color as any) ?? "cyan",
    title: options?.title,
    titleAlignment: "left",
  });
}
