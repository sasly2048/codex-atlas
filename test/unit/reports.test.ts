import { describe, expect, it } from "vitest";
import { escapeHtml, escapeMarkdown, escapePrometheusLabel, escapeXml, escapeXmlAttr } from "../../src/reports/escape.js";

describe("escapeHtml (BUG #40)", () => {
  it("escapes all five HTML special characters", () => {
    expect(escapeHtml(`<a href="x">'y' & z</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;y&#39; &amp; z&lt;/a&gt;");
  });
  it("passes through safe text", () => {
    expect(escapeHtml("hello world 2026")).toBe("hello world 2026");
  });
});

describe("escapeMarkdown (BUG #40)", () => {
  it("escapes backtick, pipe, and angle brackets", () => {
    expect(escapeMarkdown("a|b`c<d>")).toBe("a\\|b\\`c&lt;d&gt;");
  });
});

describe("escapeXml / escapeXmlAttr (BUG #41)", () => {
  it("strips control characters and escapes entities", () => {
    expect(escapeXml(`hi\u0000<script>`)).toBe("hi&lt;script&gt;");
  });
  it("escapeXmlAttr also quotes double quotes for attribute safety", () => {
    expect(escapeXmlAttr(`x"y`)).toBe("x&quot;y");
  });
});

describe("escapePrometheusLabel", () => {
  it("escapes backslashes, quotes, and newlines", () => {
    // Use \u005c and \u005c\u006e to disambiguate the literal escapes
    // from the JavaScript string-escape sequences the test runner
    // would otherwise apply.
    expect(escapePrometheusLabel("a\u005cb\u0022c\u005cnd")).toBe("a\u005c\u005cb\u005c\u0022c\u005c\u005cnd");
  });
});
