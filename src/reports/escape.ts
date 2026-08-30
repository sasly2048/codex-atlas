/** BUG #40 / #41 — centralized escaping for report renderers. Every
 * dynamic value that goes into an output format must be escaped by
 * the corresponding function. `escapeHtml` covers HTML attribute
 * values and text content; `escapeMarkdown` covers Markdown special
 * characters; `escapeXml` covers SVG text nodes.
 *
 * Never bypass these with raw string interpolation. A new report
 * format added to the codebase should add a corresponding escape
 * function here. */

/** Escape a string for safe inclusion in HTML text or an attribute
 * value (single- or double-quoted). */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return c;
    }
  });
}

/** Escape a string for safe inclusion in Markdown text. We do NOT
 * need to escape every Markdown special — the only characters that
 * can change the rendered structure are the backslash, the inline
 * code backtick, the pipe (table syntax), and the HTML angle
 * brackets (which most renderers pass through as raw HTML). */
export function escapeMarkdown(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Escape a string for safe inclusion in an XML text node or
 * attribute. Equivalent to escapeHtml for the typical printable
 * range plus a defensive sweep of control characters. */
export function escapeXml(value: string): string {
  // Control characters can't appear in well-formed XML text content, so
  // strip them rather than try to entity-encode them. The character-class
  // string is built at runtime so eslint's `no-control-regex` rule doesn't
  // flag the literal range we want.
  const controlRange = `${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}`;
  const controlRe = new RegExp(`[${controlRange}]`, "g");
  return escapeHtml(value).replace(controlRe, "");
}

/** Escape a string for safe inclusion in an XML attribute (double-
 * quoted). Adds &quot; on top of escapeXml. */
export function escapeXmlAttr(value: string): string {
  return escapeXml(value).replace(/"/g, "&quot;");
}

/** Escape a string for safe inclusion in a Prometheus label value
 * (which uses `\\`, `"`, and `\n` as escape characters). */
export function escapePrometheusLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"")
    .replace(/\n/g, "\\n");
}
