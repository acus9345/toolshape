import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  convertAll,
  convertToolCall,
  fromStrictArgs,
  isToolCall,
  readToolCall,
  readToolCalls,
  toolResult,
  ToolShapeError,
} from "../dist/index.js";

const args = { city: "Oslo", unit: "c" };

const calls = {
  openai: { id: "call_1", type: "function", function: { name: "get_weather", arguments: JSON.stringify(args) } },
  "openai-responses": { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: JSON.stringify(args) },
  anthropic: { type: "tool_use", id: "call_1", name: "get_weather", input: args },
  gemini: { functionCall: { id: "call_1", name: "get_weather", args } },
  mcp: { method: "tools/call", params: { name: "get_weather", arguments: args }, id: "call_1" },
} as const;

describe("readToolCall", () => {
  it("reads a call in every format into the same neutral form", () => {
    for (const [format, call] of Object.entries(calls)) {
      assert.deepEqual(readToolCall(call), { id: "call_1", name: "get_weather", arguments: args }, format);
      assert.ok(isToolCall(call), format);
    }
    assert.deepEqual(readToolCall({ name: "get_weather", args }), { name: "get_weather", arguments: args });
    assert.deepEqual(readToolCall({ name: "get_weather", arguments: args }), { name: "get_weather", arguments: args });
    assert.equal(isToolCall({ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }), false);
  });

  it("treats empty arguments as {} and rejects broken ones", () => {
    assert.deepEqual(readToolCall({ id: "c", type: "function", function: { name: "ping", arguments: "" } }).arguments, {});
    assert.throws(
      () => readToolCall({ id: "c", type: "function", function: { name: "ping", arguments: '{"a":' } }),
      (e: unknown) => e instanceof ToolShapeError && /arguments of the call to "ping" aren't valid JSON/.test(e.message),
    );
    assert.throws(() => readToolCall({ type: "text", text: "hi" }), ToolShapeError);
  });
});

describe("readToolCalls", () => {
  it("finds the calls in each provider's response and skips everything else", () => {
    const expected = [
      { id: "a", name: "one", arguments: {} },
      { id: "b", name: "two", arguments: { x: 1 } },
    ];
    const chat = {
      choices: [
        {
          message: {
            role: "assistant",
            content: "Calling tools",
            tool_calls: [
              { id: "a", type: "function", function: { name: "one", arguments: "{}" } },
              { id: "b", type: "function", function: { name: "two", arguments: '{"x":1}' } },
            ],
          },
        },
      ],
    };
    const responses = {
      output: [
        { type: "reasoning", id: "rs", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
        { type: "function_call", call_id: "a", name: "one", arguments: "{}" },
        { type: "function_call", call_id: "b", name: "two", arguments: '{"x":1}' },
      ],
    };
    const anthropic = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hm", signature: "s" },
        { type: "text", text: "hi" },
        { type: "tool_use", id: "a", name: "one", input: {} },
        { type: "tool_use", id: "b", name: "two", input: { x: 1 } },
      ],
    };
    const gemini = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ text: "hi" }, { functionCall: { id: "a", name: "one", args: {} } }, { functionCall: { id: "b", name: "two", args: { x: 1 } } }],
          },
        },
      ],
    };
    for (const [name, response] of Object.entries({ chat, responses, anthropic, gemini })) {
      assert.deepEqual(readToolCalls(response), expected, name);
    }
    assert.deepEqual(readToolCalls(chat.choices[0]!.message), expected);
    assert.deepEqual(readToolCalls(anthropic.content), expected);
    assert.deepEqual(readToolCalls({ role: "assistant", content: "no tools" }), []);
    assert.deepEqual(readToolCalls({ choices: [{ message: { role: "assistant", content: "plain" } }] }), []);
  });

  it("maps renamed tools back and removes the nulls strict mode added", () => {
    const original = [
      {
        name: "github.search",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "integer" },
            cursor: { type: ["string", "null"] },
            filters: {
              type: "object",
              properties: { label: { type: "string" }, state: { type: "string" } },
              required: ["state"],
            },
            tags: { type: "array", items: { type: "object", properties: { name: { type: "string" }, color: { type: "string" } } } },
          },
          required: ["query"],
        },
      },
    ];
    const { tools, renamed } = convertAll(original, "openai", { strict: true });
    assert.equal(tools[0]!.function.name, "github_search");
    const fromModel = {
      id: "c1",
      type: "function",
      function: {
        name: "github_search",
        arguments: JSON.stringify({
          query: "bug",
          limit: null,
          cursor: null,
          filters: { label: null, state: "open" },
          tags: [{ name: "x", color: null }],
        }),
      },
    };
    assert.deepEqual(readToolCall(fromModel, { renamed, tools: original }), {
      id: "c1",
      name: "github.search",
      arguments: { query: "bug", cursor: null, filters: { state: "open" }, tags: [{ name: "x" }] },
    });
    // Without the original tools, arguments are left alone.
    assert.equal(readToolCall(fromModel, { renamed }).arguments.limit, null);
  });

  it("fromStrictArgs follows $refs, anyOf branches and required nulls", () => {
    const schema = {
      type: "object",
      $defs: { Address: { type: "object", properties: { street: { type: "string" }, zip: { type: "string" } }, required: ["street"] } },
      properties: {
        home: { $ref: "#/$defs/Address" },
        work: { anyOf: [{ $ref: "#/$defs/Address" }, { type: "null" }] },
        note: { type: "string" },
        anything: {},
      },
      required: ["note"],
    };
    assert.deepEqual(
      fromStrictArgs({ home: { street: "Main", zip: null }, work: { street: "Dock", zip: null }, note: null, anything: null }, schema),
      { home: { street: "Main" }, work: { street: "Dock" }, note: null, anything: null },
    );
  });

  it("fromStrictArgs handles nullable arrays, allOf objects and discriminated unions", () => {
    const schema = {
      type: "object",
      properties: {
        tags: {
          anyOf: [{ type: "array", items: { type: "object", properties: { name: { type: "string" }, color: { type: "string" } } } }, { type: "null" }],
        },
        combined: {
          allOf: [
            { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
            { type: "object", properties: { b: { type: "string" } } },
          ],
        },
        action: {
          anyOf: [
            { type: "object", properties: { kind: { const: "a" }, x: { type: "string" } }, required: ["kind"] },
            { type: "object", properties: { kind: { const: "b" }, y: { type: "string" } }, required: ["kind"] },
          ],
        },
      },
    };
    assert.deepEqual(
      fromStrictArgs(
        {
          tags: [{ name: "bug", color: null }],
          combined: { a: "ok", b: null },
          action: { kind: "b", y: null },
        },
        schema,
      ),
      {
        tags: [{ name: "bug" }],
        combined: { a: "ok" },
        action: { kind: "b" },
      },
    );
  });

  it("fromStrictArgs preserves required nullable fields across array union branches", () => {
    const schema = {
      type: "object",
      properties: {
        items: {
          anyOf: [
            {
              type: "array",
              items: {
                type: "object",
                properties: { kind: { const: "a" }, x: { type: "string" } },
                required: ["kind"],
              },
            },
            {
              type: "array",
              items: {
                type: "object",
                properties: { kind: { const: "b" }, x: { type: ["string", "null"] } },
                required: ["kind", "x"],
              },
            },
          ],
        },
      },
    };
    assert.deepEqual(fromStrictArgs({ items: [{ kind: "b", x: null }] }, schema), {
      items: [{ kind: "b", x: null }],
    });
    assert.deepEqual(fromStrictArgs({ items: [{ kind: "a", x: null }] }, schema), {
      items: [{ kind: "a" }],
    });
  });

  it("fromStrictArgs does not pick an incompatible anyOf branch by key presence", () => {
    const branch1 = { type: "object", properties: { x: { type: ["string", "null"] } }, required: ["x"] };
    const branch2 = { type: "object", properties: { x: { type: "string" }, y: { type: "string" } } };
    assert.deepEqual(fromStrictArgs({ x: null, y: "yes" }, { anyOf: [branch1, branch2] }), { x: null, y: "yes" });
    assert.deepEqual(fromStrictArgs({ x: null, y: "yes" }, { anyOf: [branch2, branch1] }), { x: null, y: "yes" });
  });

  it("fromStrictArgs intersects overlapping allOf property schemas instead of broadening", () => {
    const schema = {
      allOf: [
        { type: "object", properties: { x: { type: "string" } } },
        { type: "object", properties: { x: { type: ["string", "null"] } } },
      ],
    };
    assert.deepEqual(fromStrictArgs({ x: null }, schema), {});
    assert.deepEqual(
      fromStrictArgs(
        { x: null },
        {
          allOf: [
            { type: "object", properties: { x: { type: ["string", "null"] } } },
            { type: "object", properties: { x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { x: null },
    );
  });

  it("fromStrictArgs preserves values for unrestricted array anyOf fallbacks", () => {
    const restricted = { type: "array", items: { type: "object", properties: { x: { type: "string" } } } };
    assert.deepEqual(
      fromStrictArgs({ rows: [{ x: null }] }, { type: "object", properties: { rows: { anyOf: [restricted, { type: "array" }] } } }),
      { rows: [{ x: null }] },
    );
    assert.deepEqual(
      fromStrictArgs({ rows: [{ x: null }] }, { type: "object", properties: { rows: { anyOf: [restricted, { type: "array", items: true }] } } }),
      { rows: [{ x: null }] },
    );
    assert.deepEqual(
      fromStrictArgs(
        { rows: [{ x: null }] },
        { type: "object", properties: { rows: { anyOf: [restricted, { type: "array", items: { type: "object", additionalProperties: true } }] } } },
      ),
      { rows: [{ x: null }] },
    );
    assert.deepEqual(
      fromStrictArgs(
        { rows: [{ x: null }] },
        {
          type: "object",
          properties: {
            rows: {
              type: "array",
              items: { anyOf: [{ type: "object", properties: { x: { type: "string" } } }, { type: "object", additionalProperties: true }] },
            },
          },
        },
      ),
      { rows: [{ x: null }] },
    );
  });

  it("fromStrictArgs respects minimum, pattern, minLength, maxItems and not when matching union branches", () => {
    assert.deepEqual(
      fromStrictArgs(
        { n: 1, x: null },
        {
          anyOf: [
            { type: "object", properties: { n: { type: "number" }, x: { type: "string" } } },
            { type: "object", properties: { n: { type: "number", minimum: 10 }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { n: 1 },
    );
    assert.deepEqual(
      fromStrictArgs(
        { s: "abc", x: null },
        {
          anyOf: [
            { type: "object", properties: { s: { type: "string" }, x: { type: "string" } } },
            { type: "object", properties: { s: { type: "string", pattern: "^[0-9]+$" }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { s: "abc" },
    );
    assert.deepEqual(
      fromStrictArgs(
        { s: "a", x: null },
        {
          anyOf: [
            { type: "object", properties: { s: { type: "string" }, x: { type: "string" } } },
            { type: "object", properties: { s: { type: "string", minLength: 5 }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { s: "a" },
    );
    assert.deepEqual(
      fromStrictArgs(
        { arr: [1, 2, 3], x: null },
        {
          anyOf: [
            { type: "object", properties: { arr: { type: "array" }, x: { type: "string" } } },
            { type: "object", properties: { arr: { type: "array", maxItems: 1 }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { arr: [1, 2, 3] },
    );
    assert.deepEqual(
      fromStrictArgs(
        { n: 1, x: null },
        {
          anyOf: [
            { type: "object", properties: { n: { type: "number" }, x: { type: "string" } } },
            { type: "object", properties: { n: { not: { const: 1 } }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { n: 1 },
    );
  });

  it("fromStrictArgs does not treat properties without type as requiring an object", () => {
    const schema = {
      anyOf: [
        { type: "object", properties: { n: { properties: { a: { type: "string" } } }, x: { type: "string" } } },
        { type: "object", properties: { n: { const: 2 }, x: { type: ["string", "null"] } } },
      ],
    };
    assert.deepEqual(fromStrictArgs({ n: 1, x: null }, schema), { n: 1 });
  });

  it("fromStrictArgs respects minContains: 0 and maxContains when matching union branches", () => {
    assert.deepEqual(
      fromStrictArgs(
        { n: [1], x: null },
        {
          anyOf: [
            { properties: { n: { type: "array", contains: { const: 2 }, minContains: 0 }, x: { type: "string" } } },
            { properties: { n: { const: [2] }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { n: [1] },
    );
    assert.deepEqual(
      fromStrictArgs(
        { n: [1, 1], x: null },
        {
          anyOf: [
            { properties: { n: { type: "array" }, x: { type: "string" } } },
            { properties: { n: { type: "array", contains: { const: 1 }, maxContains: 1 }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { n: [1, 1] },
    );
  });

  it("fromStrictArgs respects dependentRequired, if/then/else and propertyNames when matching union branches", () => {
    assert.deepEqual(
      fromStrictArgs(
        { n: { a: 1 }, x: null },
        {
          anyOf: [
            { properties: { n: { type: "object" }, x: { type: "string" } } },
            { properties: { n: { type: "object", dependentRequired: { a: ["b"] } }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { n: { a: 1 } },
    );
    assert.deepEqual(
      fromStrictArgs(
        { n: { a: 1 }, x: null },
        {
          anyOf: [
            { properties: { n: { type: "object" }, x: { type: "string" } } },
            {
              properties: {
                n: { type: "object", if: { properties: { a: { const: 1 } } }, then: { required: ["b"] } },
                x: { type: ["string", "null"] },
              },
            },
          ],
        },
      ),
      { n: { a: 1 } },
    );
    assert.deepEqual(
      fromStrictArgs(
        { n: { a: 1 }, x: null },
        {
          anyOf: [
            { properties: { n: { type: "object" }, x: { type: "string" } } },
            {
              properties: {
                n: { type: "object", if: { properties: { a: { const: 2 } } }, else: { required: ["b"] } },
                x: { type: ["string", "null"] },
              },
            },
          ],
        },
      ),
      { n: { a: 1 } },
    );
    assert.deepEqual(
      fromStrictArgs(
        { n: { a: 1 }, x: null },
        {
          anyOf: [
            { properties: { n: { type: "object" }, x: { type: "string" } } },
            { properties: { n: { type: "object", propertyNames: { pattern: "^b" } }, x: { type: ["string", "null"] } } },
          ],
        },
      ),
      { n: { a: 1 } },
    );
  });
});

describe("convertToolCall", () => {
  it("writes a call in every format, and back", () => {
    for (const [to, expected] of Object.entries(calls)) {
      if (to === "mcp") continue;
      const written = convertToolCall(calls.anthropic, to as keyof typeof calls);
      if (to === "openai-responses") assert.deepEqual(written, { type: "function_call", call_id: "call_1", name: "get_weather", arguments: JSON.stringify(args) });
      else assert.deepEqual(written, expected, to);
      assert.deepEqual(readToolCall(written), { id: "call_1", name: "get_weather", arguments: args });
    }
    assert.deepEqual(convertToolCall(calls.openai, "mcp"), { name: "get_weather", arguments: args });
  });

  it("generates ids where the target needs one", () => {
    const fromGemini = { functionCall: { name: "ping", args: {} } };
    const openai = convertToolCall(fromGemini, "openai");
    const anthropic = convertToolCall(fromGemini, "anthropic");
    assert.match(openai.id, /^call_/);
    assert.match(anthropic.id, /^toolu_/);
    assert.notEqual(convertToolCall(fromGemini, "openai").id, openai.id);
    assert.deepEqual(convertToolCall(fromGemini, "gemini"), fromGemini);
  });
});

describe("toolResult", () => {
  it("wraps results for each provider", () => {
    const result = { temp: 4, sky: "rain" };
    assert.deepEqual(toolResult(result, "openai", { id: "call_1" }), { role: "tool", tool_call_id: "call_1", content: '{"temp":4,"sky":"rain"}' });
    assert.deepEqual(toolResult("4 C", "openai-responses", { id: "call_1" }), { type: "function_call_output", call_id: "call_1", output: "4 C" });
    assert.deepEqual(toolResult("4 C", "anthropic", { id: "call_1" }), { type: "tool_result", tool_use_id: "call_1", content: "4 C" });
    assert.deepEqual(toolResult(result, "gemini", { name: "get_weather" }), { functionResponse: { name: "get_weather", response: result } });
    assert.deepEqual(toolResult("4 C", "gemini", { name: "get_weather", id: "c" }), {
      functionResponse: { id: "c", name: "get_weather", response: { output: "4 C" } },
    });
    assert.deepEqual(toolResult(result, "mcp"), { content: [{ type: "text", text: '{"temp":4,"sky":"rain"}' }], structuredContent: result });
  });

  it("marks errors and insists on ids and names", () => {
    assert.deepEqual(toolResult("City not found", "anthropic", { id: "t", isError: true }), {
      type: "tool_result",
      tool_use_id: "t",
      content: "City not found",
      is_error: true,
    });
    assert.equal(toolResult("City not found", "openai", { id: "t", isError: true }).content, "Error: City not found");
    assert.deepEqual(toolResult("City not found", "gemini", { name: "w", isError: true }).functionResponse.response, { error: "City not found" });
    assert.deepEqual(toolResult("City not found", "mcp", { isError: true }), { content: [{ type: "text", text: "City not found" }], isError: true });
    assert.throws(() => toolResult("x", "openai"), /needs the id of the call/);
    assert.throws(() => toolResult("x", "gemini"), /needs the tool's name/);
  });
});
