# Changelog

All notable changes to this project are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [0.2.1] - 2026-12-27

### Fixed

- `$ref`s that are percent-encoded (`#/definitions/Partial%3CFoo%3E`), go through an array (`#/properties/a/anyOf/0`, as zod-to-json-schema writes them) or point to the root (`#`) are resolved instead of becoming an empty schema.
- `allOf` keeps the properties of nested `allOf` parts and keywords such as `anyOf`, `enum` and `pattern`, which were dropped without a warning. A tool whose root schema is an `allOf` keeps its arguments for Gemini.
- For Gemini, an optional nested type keeps the field's own description, `type: ["string", "array"]` puts `items` into the array branch, and a root schema that is a free-form map is dropped with a warning instead of silently.
- Reading a nullable Gemini enum adds `null` to the enum, so null stays allowed.
- OpenAI strict mode lets optional `const` properties be null, and merges `allOf` instead of closing each part, which made the schema impossible to satisfy.
- `{ "type": "object" }` without `properties`, which many MCP servers send for tools without arguments, gets `properties: {}` as documented; OpenAI rejects it otherwise.
- `fromStrictArgs()` removes forced `null`s in the matching union branch, nullable lists, all `allOf` parts and every level of recursive schemas.

## [0.2.0] - 2026-10-19

### Added

- `readToolCalls()` and `readToolCall()` read tool calls from OpenAI chat completions, Responses API output, Anthropic messages, Gemini responses and MCP `tools/call` requests into one `{ id, name, arguments }` form.
- With `{ renamed, tools }`, calls get their original tool names back, and `fromStrictArgs()` removes the `null`s OpenAI strict mode forces into optional arguments.
- `convertToolCall()` writes a call in another provider's format, for replaying conversations.
- `toolResult()` wraps a tool's result as an OpenAI `tool` message, a Responses `function_call_output`, an Anthropic `tool_result`, a Gemini `functionResponse` or an MCP `CallToolResult`, including errors.
- `isToolCall()`.

## [0.1.0] - 2026-10-18

### Added

- `convert()` and `toOpenAI()`, `toOpenAIResponses()`, `toAnthropic()`, `toGemini()`, `toMCP()` convert a tool definition from any of those formats to any other, detecting the source format.
- `convertAll()` converts lists, Gemini tools and MCP `tools/list` results, collects warnings, keeps renamed tools unique and returns a map back to the original names.
- Gemini schema conversion: `$ref` inlining (recursion-safe), nullable unions, `const`, `oneOf`, `allOf` and exclusive bounds rewritten, unsupported formats and keywords dropped with warnings, `parameters` omitted for tools without arguments, optional uppercase types or `parametersJsonSchema`.
- OpenAI strict mode conversion; Responses API tools default to `strict: false`.
- Tool names fixed per target's rules.
- `toolshape` CLI.

[0.2.1]: https://github.com/acus9345/toolshape/releases/tag/v0.2.1
[0.2.0]: https://github.com/acus9345/toolshape/releases/tag/v0.2.0
[0.1.0]: https://github.com/acus9345/toolshape/releases/tag/v0.1.0
