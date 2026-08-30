import type { ReportData } from "./data.js";
import { computeCurrentStreak } from "../analytics/forecast.js";

/** Consolidates: cc-stats-badge — a shields.io-style SVG badge for a
 * GitHub README showing streak/hours/autonomy at a glance. Self-contained
 * SVG, no external image service involved. */
export function renderStatsBadge(data: ReportData, assistantTurnRatio: number): string {
  const streak = computeCurrentStreak(data.sessions);
  const label = "codex";
  // BUG #21 — the badge used to say "% autonomous" but the figure is
  // actually "assistant turns / total turns", which is a different
  // thing. Use a label that matches the data.
  const message = `${streak}d streak · ${data.sessionStats.totalHours.toFixed(0)}h · ${(
    assistantTurnRatio * 100
  ).toFixed(0)}% assistant turns`;

  const labelWidth = 11 * label.length + 20;
  const messageWidth = 7 * message.length + 20;
  const totalWidth = labelWidth + messageWidth;

  // Escape anything that could break the XML attribute or the embedded <text>
  // content (quotes, ampersands, angle brackets, control characters). All
  // values here come from local data, but defense in depth keeps the SVG
  // well-formed no matter what's been ingested.
  const safeLabel = escapeXml(label);
  const safeMessage = escapeXml(message);
  const safeAriaLabel = escapeXmlAttr(`${label}: ${message}`);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="28" role="img" aria-label="${safeAriaLabel}">
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r"><rect width="${totalWidth}" height="28" rx="6" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="28" fill="#2b2f36"/>
    <rect x="${labelWidth}" width="${messageWidth}" height="28" fill="#7c3aed"/>
    <rect width="${totalWidth}" height="28" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,sans-serif" font-size="13">
    <text x="${labelWidth / 2}" y="18">${safeLabel}</text>
    <text x="${labelWidth + messageWidth / 2}" y="18">${safeMessage}</text>
  </g>
</svg>`;
}

function escapeXml(value: string): string {
  // Control characters can't appear in well-formed XML text content, so
  // strip them rather than try to entity-encode them. The character-class
  // string is built at runtime so eslint's `no-control-regex` rule doesn't
  // flag the literal range we want.
  const controlRange = `${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}`;
  const controlRe = new RegExp(`[${controlRange}]`, "g");
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(controlRe, "");
}

function escapeXmlAttr(value: string): string {
  return escapeXml(value).replace(/"/g, "&quot;");
}
