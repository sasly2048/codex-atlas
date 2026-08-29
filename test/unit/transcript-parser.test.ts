import { describe, expect, it } from "vitest";
import { parseTranscript, categorizeTool } from "../../src/services/transcript-parser.js";

function line(obj: unknown): string {
  return JSON.stringify(obj);
}

describe("categorizeTool", () => {
  it("maps known Codex tools to categories", () => {
    expect(categorizeTool("shell_command")).toBe("execute");
    expect(categorizeTool("update_plan")).toBe("task");
    expect(categorizeTool("apply_patch")).toBe("edit");
    expect(categorizeTool("spawn_agent")).toBe("task");
  });

  it("falls back to other for unknown tools", () => {
    expect(categorizeTool("SomeRandomTool")).toBe("other");
    expect(categorizeTool("mcp__some_server")).toBe("other");
  });
});

describe("parseTranscript", () => {
  const sessionId = "019ff44f-57de-7640-bf51-3df9042b7e3b";
  const filePath = "/home/x/.codex/sessions/2026/01/01/rollout-2026-01-01T10-00-00-019ff44f.jsonl";
  const cwd = "/tmp/demo";

  it("returns null when no valid session lines exist", () => {
    expect(parseTranscript(filePath, ["not json", ""])).toBeNull();
  });

  it("extracts session metadata and tool calls from a well-formed Codex transcript", () => {
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: {
          id: sessionId,
          timestamp: "2026-01-01T10:00:00.000Z",
          cwd,
          cli_version: "0.146.0",
          model_provider: "openai",
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:00.500Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "t1" },
      }),
      line({
        timestamp: "2026-01-01T10:00:00.500Z",
        type: "event_msg",
        payload: { type: "user_message", message: "please fix the bug" },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          id: "rs_1",
          summary: [],
          encrypted_content: "gAAAAAtest",
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_1",
          name: "shell_command",
          call_id: "call_1",
          arguments: JSON.stringify({ command: "ls -la", workdir: cwd }),
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          id: "fco_1",
          call_id: "call_1",
          output: "total 4\ndrwxr-xr-x  . ..\n",
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 200,
              cache_write_input_tokens: 0,
              output_tokens: 50,
              reasoning_output_tokens: 10,
              total_tokens: 1050,
            },
            last_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 200,
              cache_write_input_tokens: 0,
              output_tokens: 50,
              reasoning_output_tokens: 10,
              total_tokens: 1050,
            },
            model_context_window: 258400,
          },
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:10.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "Done." },
      }),
      line({
        timestamp: "2026-01-01T10:00:11.000Z",
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1" },
      }),
    ];

    const parsed = parseTranscript(filePath, lines);
    expect(parsed).not.toBeNull();
    expect(parsed!.session.id).toBe(sessionId);
    expect(parsed!.session.cwd).toBe(cwd);
    // 1 user + 1 agent (from agent_message) = 2
    expect(parsed!.session.assistantTurnCount).toBe(1);
    expect(parsed!.session.userTurnCount).toBe(1);
    expect(parsed!.session.thinkingBlockCount).toBe(1);
    expect(parsed!.session.toolCallCount).toBe(1);
    expect(parsed!.session.inputTokens).toBe(1000);
    expect(parsed!.session.outputTokens).toBe(50);
    expect(parsed!.session.cacheReadTokens).toBe(200);
    expect(parsed!.session.maxContextTokens).toBe(1200);
    // model_provider is surfaced as the model when no model name is set
    expect(parsed!.session.model).toBe("openai");
    // project label derived from the last 2 cwd segments
    expect(parsed!.session.project).toBe("tmp/demo");
    expect(parsed!.toolCalls).toHaveLength(1);
    expect(parsed!.toolCalls[0]).toMatchObject({
      toolName: "shell_command",
      status: "success",
      category: "execute",
      command: "ls -la",
    });
  });

  it("marks an execution-error function_call_output as an error", () => {
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_2",
          name: "shell_command",
          call_id: "call_2",
          arguments: JSON.stringify({ command: "false" }),
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          id: "fco_2",
          call_id: "call_2",
          output: "execution error: shell exited with code 1",
        },
      }),
    ];

    const parsed = parseTranscript(filePath, lines);
    expect(parsed!.session.errorCount).toBe(1);
    expect(parsed!.toolCalls[0]!.status).toBe("error");
  });

  it("tolerates a corrupted line without aborting the rest of the file", () => {
    const lines = [
      "{ this is not valid json",
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_3",
          name: "shell_command",
          call_id: "call_3",
          arguments: JSON.stringify({ command: "ls" }),
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          id: "fco_3",
          call_id: "call_3",
          output: "ok",
        },
      }),
    ];

    const parsed = parseTranscript(filePath, lines);
    expect(parsed).not.toBeNull();
    expect(parsed!.toolCalls).toHaveLength(1);
  });

  it("flushes a function_call with no matching function_call_output as status unknown", () => {
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_orphan",
          name: "shell_command",
          call_id: "call_orphan",
          arguments: JSON.stringify({ command: "sleep 100" }),
        },
      }),
    ];

    const parsed = parseTranscript(filePath, lines);
    expect(parsed!.toolCalls).toHaveLength(1);
    expect(parsed!.toolCalls[0]!.status).toBe("unknown");
  });

  it("keeps multiple function_calls in the same turn distinct when call_ids are missing", () => {
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          arguments: JSON.stringify({ command: "ls" }),
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.500Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          arguments: JSON.stringify({ command: "pwd" }),
        },
      }),
    ];

    // Both function_calls lack a call_id, so they can't be linked to a
    // function_call_output. The parser flushes them as "unknown" so the
    // user still sees rows in tool-usage.
    const parsed = parseTranscript(filePath, lines);
    expect(parsed!.toolCalls).toHaveLength(2);
    const commands = parsed!.toolCalls.map((c) => c.command).sort();
    expect(commands).toEqual(["ls", "pwd"]);
    expect(parsed!.toolCalls.every((c) => c.status === "unknown")).toBe(true);
  });

  it("counts spawn_agent and wait_agent as subagent lifecycle markers", () => {
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "spawn_agent",
          call_id: "sp_1",
          arguments: JSON.stringify({ task_name: "ui_audit", agent_type: "explore", message: "go" }),
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:30.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "sp_1",
          output: "agent finished",
        },
      }),
    ];

    const parsed = parseTranscript(filePath, lines);
    expect(parsed!.session.subagentCount).toBe(1);
    expect(parsed!.toolCalls).toHaveLength(1);
  });

  it("counts only event_msg user_message / agent_message for turn totals, ignoring response_item role echoes", () => {
    // Codex emits two message-bearing shapes:
    //   1. `event_msg` with `type: "user_message" | "agent_message"` — one
    //      per real user/agent turn.
    //   2. `response_item` with `type: "message"` and a `role` — the raw
    //      chat-completion payload echo, which fires once per message
    //      AND adds a `role: "developer"` line for every system prompt.
    // The turn counts must come from (1) only; otherwise userTurnCount
    // explodes by an order of magnitude.
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:00.500Z",
        type: "event_msg",
        payload: { type: "user_message", message: "go" },
      }),
      line({
        timestamp: "2026-01-01T10:00:00.500Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "go" }],
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "<system prompt>" }],
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.500Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "ok" },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.500Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      }),
    ];
    const parsed = parseTranscript(filePath, lines);
    // 1 real user turn (from event_msg), 0 from response_item echoes.
    expect(parsed!.session.userTurnCount).toBe(1);
    // 1 real agent turn (from event_msg), 0 from response_item echoes.
    expect(parsed!.session.assistantTurnCount).toBe(1);
  });

  it("accepts older Codex rollouts whose function_call_output is a content-block array", () => {
    // Older Codex versions emitted `output: [{type:"input_text", text:"..."}, ...]`
    // instead of a single string. The parser should still surface the joined
    // text in the preview and detect error prefixes the same way.
    const lines = [
      line({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, timestamp: "2026-01-01T10:00:00.000Z", cwd },
      }),
      line({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          call_id: "call_array",
          arguments: JSON.stringify({ command: "ls" }),
        },
      }),
      line({
        timestamp: "2026-01-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_array",
          output: [
            { type: "input_text", text: "file1" },
            { type: "input_text", text: "file2" },
          ],
        },
      }),
    ];
    const parsed = parseTranscript(filePath, lines);
    expect(parsed!.toolCalls).toHaveLength(1);
    expect(parsed!.toolCalls[0]!.inputPreview).toBe("file1\nfile2");
    expect(parsed!.toolCalls[0]!.status).toBe("success");
  });
});
