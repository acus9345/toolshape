/**
 * Tool calls and tool results: reading the calls a model makes in any provider's format, writing them
 * in another (to replay a conversation), and wrapping your tool's result the way each provider wants it.
 */
import { FORMATS, toTools, ToolShapeError, type Format } from "./index.js";
import { inlineRefs, type JsonSchema } from "./schema.js";

/** A tool call in neutral form. */
export interface ToolCall {
  /** The call id (`call_id` / `tool_use_id`). Gemini and MCP calls often have none. */
  id?: string;
  name: string;
  /** Parsed arguments. */
  arguments: Record<string, unknown>;
}

export interface ReadCallOptions {
  /** New name → original name, as returned by `convertAll()`. Calls to renamed tools get their original name back. */
  renamed?: Record<string, string>;
  /**
   * The original tool definitions, in any format. When given, `null`s that OpenAI strict mode forced into optional
   * arguments are removed again (see `fromStrictArgs()`), so the tool sees the arguments its own schema expects.
   */
  tools?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a value looks like a tool call in any supported format. */
export function isToolCall(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (value.type === "function" && isObject(value.function) && !("parameters" in value.function)) return true;
  if (value.type === "function_call" || value.type === "tool_use") return true;
  if (isObject(value.functionCall)) return true;
  if (value.method === "tools/call" && isObject(value.params)) return true;
  return typeof value.name === "string" && ("args" in value || "input" in value || "arguments" in value) && value.type === undefined;
}

/** Read one tool call in any format into the neutral {@link ToolCall} form. */
export function readToolCall(call: unknown, options: ReadCallOptions = {}): ToolCall {
  return finish(parseCall(call), options, schemasFor(options));
}

/**
 * Read every tool call in a model response: an OpenAI chat completion or assistant message, a Responses API
 * response or its `output`, an Anthropic message or its `content`, a Gemini response, candidate content or parts,
 * or a list of calls. Anything that isn't a tool call (text, reasoning) is skipped.
 */
export function readToolCalls(response: unknown, options: ReadCallOptions = {}): ToolCall[] {
  const schemas = schemasFor(options);
  return collectCalls(response).map((c) => finish(parseCall(c), options, schemas));
}

function collectCalls(r: unknown): unknown[] {
  if (Array.isArray(r)) return r.flatMap((x) => (isToolCall(x) ? [x] : isObject(x) && Array.isArray(x.parts) ? collectCalls(x) : []));
  if (!isObject(r)) throw new ToolShapeError(`expected a model response or a tool call, got ${describe(r)}.`);
  if (Array.isArray(r.choices)) {
    const message = isObject(r.choices[0]) ? r.choices[0].message : undefined;
    return isObject(message) && Array.isArray(message.tool_calls) ? message.tool_calls : [];
  }
  if (Array.isArray(r.tool_calls)) return r.tool_calls;
  if (Array.isArray(r.output)) return r.output.filter(isToolCall);
  if (Array.isArray(r.candidates)) {
    const content = isObject(r.candidates[0]) ? r.candidates[0].content : undefined;
    return isObject(content) && Array.isArray(content.parts) ? content.parts.filter(isToolCall) : [];
  }
  if (Array.isArray(r.parts)) return r.parts.filter(isToolCall);
  if (Array.isArray(r.content)) return r.content.filter(isToolCall);
  if (isToolCall(r)) return [r];
  if (r.role !== undefined || r.type === "message") return [];
  throw new ToolShapeError(`can't find tool calls in ${describe(r)}.`);
}

function parseCall(call: unknown): ToolCall {
  if (!isToolCall(call)) {
    throw new ToolShapeError(`expected a tool call (OpenAI, Responses, Anthropic, Gemini or MCP), got ${describe(call)}.`);
  }
  const c = call as Record<string, unknown>;
  if (c.type === "function" && isObject(c.function)) return make(c.id, c.function.name, c.function.arguments);
  if (c.type === "function_call") return make(c.call_id ?? c.id, c.name, c.arguments);
  if (c.type === "tool_use") return make(c.id, c.name, c.input);
  if (isObject(c.functionCall)) return make(c.functionCall.id, c.functionCall.name, c.functionCall.args);
  if (c.method === "tools/call" && isObject(c.params)) return make(c.id, c.params.name, c.params.arguments);
  return make(c.id, c.name, c.args ?? c.input ?? c.arguments);
}

function make(id: unknown, name: unknown, args: unknown): ToolCall {
  if (typeof name !== "string" || name === "") throw new ToolShapeError(`tool call has no name.`);
  let parsed = args;
  if (typeof args === "string") {
    try {
      parsed = args.trim() === "" ? {} : JSON.parse(args);
    } catch {
      throw new ToolShapeError(`arguments of the call to "${name}" aren't valid JSON: ${describe(args)}.`);
    }
  }
  parsed ??= {};
  if (!isObject(parsed)) throw new ToolShapeError(`arguments of the call to "${name}" must be an object, got ${describe(parsed)}.`);
  return { ...(typeof id === "string" || typeof id === "number" ? { id: String(id) } : {}), name, arguments: parsed };
}

function schemasFor(options: ReadCallOptions): Map<string, JsonSchema> | undefined {
  if (options.tools === undefined) return undefined;
  return new Map(toTools(options.tools).map((t) => [t.name, t.parameters]));
}

function finish(call: ToolCall, options: ReadCallOptions, schemas: Map<string, JsonSchema> | undefined): ToolCall {
  const name = options.renamed?.[call.name] ?? call.name;
  const schema = schemas?.get(name);
  return { ...call, name, arguments: schema ? fromStrictArgs(call.arguments, schema) : call.arguments };
}

/**
 * Undo what OpenAI strict mode does to optional arguments: strict schemas make every property required and
 * optional ones nullable, so the model sends `null` for arguments it means to leave out. Given the tool's
 * original schema, this removes those `null`s again, at every depth. A `null` the original schema allows stays.
 */
export function fromStrictArgs(args: Record<string, unknown>, originalSchema: JsonSchema): Record<string, unknown> {
  const schema = inlineRefs(originalSchema, () => {});
  return walk(args, schema) as Record<string, unknown>;
}

function walk(value: unknown, schema: unknown): unknown {
  if (!isObject(schema)) return value;
  if (Array.isArray(value)) {
    const items = arrayItems(schema, value);
    return items === undefined ? value : value.map((v) => walk(v, items));
  }
  if (!isObject(value)) return value;
  const branch = objectBranch(schema, value);
  if (!branch) return value;
  const props = isObject(branch.properties) ? branch.properties : {};
  const required = new Set(Array.isArray(branch.required) ? (branch.required as string[]) : []);
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === null && !required.has(key) && key in props && !allowsNull(props[key])) continue;
    out[key] = walk(v, props[key]);
  }
  return out;
}

function arrayItems(schema: Record<string, unknown>, value: unknown[]): unknown {
  const parts: unknown[] = [];
  if ("items" in schema && !Array.isArray(schema.items)) parts.push(schema.items);
  if (Array.isArray(schema.allOf)) {
    for (const s of schema.allOf) {
      if (isObject(s)) {
        const found = arrayItems(s, value);
        if (found !== undefined) parts.push(found);
      }
    }
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (!Array.isArray(list)) continue;
    const direct = list.filter((s) => matchesSchema(value, s, false));
    const matched = direct.length > 0 ? direct : list.filter((s) => matchesSchema(value, s, true));
    if (matched.length === 0) continue;
    const branches: unknown[] = [];
    let unrestricted = false;
    for (const s of matched) {
      if (s === true) {
        unrestricted = true;
        break;
      }
      if (isObject(s)) {
        const found = arrayItems(s, value);
        if (found === undefined || found === true) {
          unrestricted = true;
          break;
        }
        branches.push(found);
      }
    }
    if (unrestricted) continue;
    if (branches.length === 1) parts.push(branches[0]);
    else if (branches.length > 1) parts.push({ [key]: branches });
  }
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : { allOf: parts };
}

function intersectSchemas(a: unknown, b: unknown): unknown {
  const parts: unknown[] = [];
  if (isObject(a) && Array.isArray(a.allOf) && Object.keys(a).length === 1) parts.push(...a.allOf);
  else parts.push(a);
  if (isObject(b) && Array.isArray(b.allOf) && Object.keys(b).length === 1) parts.push(...b.allOf);
  else parts.push(b);
  return { allOf: parts };
}

/** Merge `properties` and `required` for an object schema, including `allOf` and matching `anyOf`/`oneOf` branches. */
function objectBranch(schema: Record<string, unknown>, value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isObject(schema.properties)) return schema;
  if (Array.isArray(schema.allOf)) {
    const mergedProps: Record<string, unknown> = {};
    const mergedRequired: string[] = [];
    let additionalProperties: unknown;
    let found = false;
    for (const s of schema.allOf) {
      if (!isObject(s)) continue;
      const b = objectBranch(s, value);
      if (!b) continue;
      found = true;
      if (isObject(b.properties)) {
        for (const [k, propSchema] of Object.entries(b.properties)) {
          mergedProps[k] = k in mergedProps ? intersectSchemas(mergedProps[k], propSchema) : propSchema;
        }
      }
      if (Array.isArray(b.required)) mergedRequired.push(...(b.required as string[]));
      if (b.additionalProperties === false) additionalProperties = false;
    }
    if (found) {
      return {
        properties: mergedProps,
        required: [...new Set(mergedRequired)],
        ...(additionalProperties === false ? { additionalProperties: false } : {}),
      };
    }
  }
  for (const key of ["anyOf", "oneOf"]) {
    const list = schema[key];
    if (!Array.isArray(list)) continue;
    const candidates: { raw: unknown; branch: Record<string, unknown> }[] = [];
    for (const s of list) {
      if (s === true) {
        candidates.push({ raw: s, branch: {} });
      } else if (isObject(s)) {
        const b = objectBranch(s, value);
        if (b) candidates.push({ raw: s, branch: b });
        else if (matchesSchema(value, s, false) || matchesSchema(value, s, true)) candidates.push({ raw: s, branch: s });
      }
    }
    if (candidates.length === 1) return candidates[0]?.branch;
    if (candidates.length > 1) return pickBranch(candidates, value);
  }
  return undefined;
}

function pickBranch(
  candidates: { raw: unknown; branch: Record<string, unknown> }[],
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  let best: Record<string, unknown> | undefined;
  let bestDirect = false;
  let bestScore = -1;
  for (const { raw, branch } of candidates) {
    const direct = matchesSchema(value, raw, false);
    if (!direct && !matchesSchema(value, raw, true)) continue;
    const props = isObject(branch.properties) ? branch.properties : {};
    let score = 0;
    for (const [k, propSchema] of Object.entries(props)) {
      if (!(k in value) || !isObject(propSchema)) continue;
      if ("const" in propSchema && deepEqual(value[k], propSchema.const)) score += 10;
      else if (Array.isArray(propSchema.enum) && propSchema.enum.some((e) => deepEqual(value[k], e))) score += 5;
      else if (value[k] !== null || allowsNull(propSchema)) score += 1;
    }
    if (best === undefined || (direct && !bestDirect) || (direct === bestDirect && score > bestScore)) {
      best = branch;
      bestDirect = direct;
      bestScore = score;
    }
  }
  return best;
}

function matchesSchema(value: unknown, schema: unknown, allowOptionalNulls: boolean): boolean {
  if (schema === false) return false;
  if (!isObject(schema)) return true;
  if ("const" in schema && !deepEqual(value, schema.const)) return false;
  if (Array.isArray(schema.enum) && !(value === null && schema.nullable === true) && !schema.enum.some((e) => deepEqual(value, e))) return false;
  if (typeof schema.type === "string") {
    if (!(value === null && schema.nullable === true) && !matchesType(value, schema.type)) return false;
  } else if (Array.isArray(schema.type)) {
    if (!(value === null && schema.nullable === true) && !schema.type.some((t) => typeof t === "string" && matchesType(value, t))) return false;
  }
  if ("not" in schema && matchesSchema(value, schema.not, false)) return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((s) => matchesSchema(value, s, allowOptionalNulls))) return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s) => matchesSchema(value, s, allowOptionalNulls))) return false;
  if (Array.isArray(schema.oneOf) && !schema.oneOf.some((s) => matchesSchema(value, s, allowOptionalNulls))) return false;
  if ("if" in schema) {
    if (matchesSchema(value, schema.if, allowOptionalNulls)) {
      if ("then" in schema && !matchesSchema(value, schema.then, allowOptionalNulls)) return false;
    } else if ("else" in schema && !matchesSchema(value, schema.else, allowOptionalNulls)) {
      return false;
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
    if (schema.exclusiveMinimum === true && typeof schema.minimum === "number" && value <= schema.minimum) return false;
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return false;
    if (schema.exclusiveMaximum === true && typeof schema.maximum === "number" && value >= schema.maximum) return false;
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const rem = Math.abs(value % schema.multipleOf);
      if (rem > 1e-9 && Math.abs(rem - schema.multipleOf) > 1e-9) return false;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && [...value].length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && [...value].length > schema.maxLength) return false;
    if (typeof schema.pattern === "string" && !matchesPattern(value, schema.pattern)) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) return false;
        }
      }
    }
    if (Array.isArray(schema.prefixItems)) {
      const len = Math.min(value.length, schema.prefixItems.length);
      for (let i = 0; i < len; i++) {
        if (!matchesSchema(value[i], schema.prefixItems[i], allowOptionalNulls)) return false;
      }
    }
    if ("items" in schema && !Array.isArray(schema.items)) {
      const start = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0;
      for (let i = start; i < value.length; i++) {
        if (!matchesSchema(value[i], schema.items, allowOptionalNulls)) return false;
      }
    }
    if ("contains" in schema) {
      let count = 0;
      for (const v of value) {
        if (matchesSchema(v, schema.contains, allowOptionalNulls)) count++;
      }
      const min = typeof schema.minContains === "number" ? schema.minContains : 1;
      if (count < min) return false;
      if (typeof schema.maxContains === "number" && count > schema.maxContains) return false;
    }
  }
  if (isObject(value)) {
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
    for (const req of required) {
      if (!(req in value)) return false;
    }
    const props = isObject(schema.properties) ? schema.properties : {};
    const isOmittedOptionalNull = (k: string) =>
      allowOptionalNulls && value[k] === null && !required.has(k) && k in props && !allowsNull(props[k]);
    const hasKey = (k: string) => k in value && !isOmittedOptionalNull(k);
    for (const [k, propSchema] of Object.entries(props)) {
      if (!(k in value)) continue;
      const v = value[k];
      if (v === null && allowOptionalNulls && !required.has(k)) continue;
      if (!matchesSchema(v, propSchema, allowOptionalNulls)) return false;
    }
    const patternProps = isObject(schema.patternProperties) ? Object.entries(schema.patternProperties) : [];
    const matchedPatternKeys = new Set<string>();
    if (patternProps.length > 0) {
      for (const [k, v] of Object.entries(value)) {
        if (isOmittedOptionalNull(k)) continue;
        for (const [pattern, patSchema] of patternProps) {
          if (matchesPattern(k, pattern)) {
            matchedPatternKeys.add(k);
            if (!matchesSchema(v, patSchema, allowOptionalNulls)) return false;
          }
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!(k in props) && !matchedPatternKeys.has(k)) return false;
      }
    } else if (isObject(schema.additionalProperties)) {
      for (const [k, v] of Object.entries(value)) {
        if (!(k in props) && !matchedPatternKeys.has(k) && !matchesSchema(v, schema.additionalProperties, allowOptionalNulls)) return false;
      }
    }
    if ("propertyNames" in schema) {
      for (const k of Object.keys(value)) {
        if (!isOmittedOptionalNull(k) && !matchesSchema(k, schema.propertyNames, false)) return false;
      }
    }
    if (isObject(schema.dependentRequired)) {
      for (const [k, deps] of Object.entries(schema.dependentRequired)) {
        if (!hasKey(k) || !Array.isArray(deps)) continue;
        for (const dep of deps) {
          if (typeof dep === "string" && !hasKey(dep)) return false;
        }
      }
    }
    if (isObject(schema.dependentSchemas)) {
      for (const [k, depSchema] of Object.entries(schema.dependentSchemas)) {
        if (hasKey(k) && !matchesSchema(value, depSchema, allowOptionalNulls)) return false;
      }
    }
    if (isObject(schema.dependencies)) {
      for (const [k, dep] of Object.entries(schema.dependencies)) {
        if (!hasKey(k)) continue;
        if (Array.isArray(dep)) {
          for (const reqKey of dep) {
            if (typeof reqKey === "string" && !hasKey(reqKey)) return false;
          }
        } else if (!matchesSchema(value, dep, allowOptionalNulls)) {
          return false;
        }
      }
    }
    if (typeof schema.minProperties === "number" || typeof schema.maxProperties === "number") {
      const keys = Object.keys(value).filter(hasKey);
      if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) return false;
      if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) return false;
    }
  }
  return true;
}

function matchesPattern(value: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, "u").test(value);
  } catch {
    try {
      return new RegExp(pattern).test(value);
    } catch {
      return true;
    }
  }
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    default:
      return true;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

function allowsNull(schema: unknown): boolean {
  if (!isObject(schema)) return true;
  if (schema.nullable === true) return true;
  if (Array.isArray(schema.allOf)) {
    if (!schema.allOf.every(allowsNull)) return false;
    const { allOf: _, ...rest } = schema;
    return allowsNull(rest);
  }
  if (schema.type === "null" || schema.const === null) return true;
  if (Array.isArray(schema.type) && schema.type.includes("null")) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  for (const key of ["anyOf", "oneOf"]) {
    const list = schema[key];
    if (Array.isArray(list) && list.some(allowsNull)) return true;
  }
  // No type at all means anything goes, null included.
  return schema.type === undefined && schema.enum === undefined && schema.const === undefined && !isObject(schema.properties) &&
    schema.anyOf === undefined && schema.oneOf === undefined;
}

// --- writing -------------------------------------------------------------------

export type OpenAIToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type OpenAIResponsesToolCall = { type: "function_call"; call_id: string; name: string; arguments: string };
export type AnthropicToolCall = { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
export type GeminiToolCall = { functionCall: { id?: string; name: string; args: Record<string, unknown> } };
export type MCPToolCall = { name: string; arguments: Record<string, unknown> };

type ConvertedCall = {
  openai: OpenAIToolCall;
  "openai-responses": OpenAIResponsesToolCall;
  anthropic: AnthropicToolCall;
  gemini: GeminiToolCall;
  mcp: MCPToolCall;
};

/**
 * Write a tool call (in any format) in the `to` format, for replaying a conversation to another provider.
 * OpenAI and Anthropic need an id; one is generated when the call has none. MCP gets `tools/call` params.
 */
export function convertToolCall<F extends Format>(call: unknown, to: F): ConvertedCall[F] {
  const c = readToolCall(call);
  const id = c.id ?? generatedId(to);
  const written: { [K in Format]: () => ConvertedCall[K] } = {
    openai: () => ({ id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }),
    "openai-responses": () => ({ type: "function_call", call_id: id, name: c.name, arguments: JSON.stringify(c.arguments) }),
    anthropic: () => ({ type: "tool_use", id, name: c.name, input: c.arguments }),
    gemini: () => ({ functionCall: { ...(c.id === undefined ? {} : { id: c.id }), name: c.name, args: c.arguments } }),
    mcp: () => ({ name: c.name, arguments: c.arguments }),
  };
  const write = written[to];
  if (!write) throw new ToolShapeError(`unknown target format "${String(to)}". Use one of: ${FORMATS.join(", ")}.`);
  return write();
}

let counter = 0;
function generatedId(to: Format): string {
  const random = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  counter = (counter + 1) % 1e6;
  return `${to === "anthropic" ? "toolu_" : "call_"}${random}${counter.toString(36)}`;
}

export interface ToolResultOptions {
  /** The id of the call this answers. Required for OpenAI, Responses and Anthropic. */
  id?: string;
  /** The tool's name. Required for Gemini. */
  name?: string;
  /** The tool failed: Anthropic `is_error`, MCP `isError`, Gemini `{ error }`, and an `Error: ` prefix for OpenAI. */
  isError?: boolean;
}

export type OpenAIToolResult = { role: "tool"; tool_call_id: string; content: string };
export type OpenAIResponsesToolResult = { type: "function_call_output"; call_id: string; output: string };
export type AnthropicToolResult = { type: "tool_result"; tool_use_id: string; content: string; is_error?: true };
export type GeminiToolResult = { functionResponse: { id?: string; name: string; response: Record<string, unknown> } };
export type MCPToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: true };

type ConvertedResult = {
  openai: OpenAIToolResult;
  "openai-responses": OpenAIResponsesToolResult;
  anthropic: AnthropicToolResult;
  gemini: GeminiToolResult;
  mcp: MCPToolResult;
};

/**
 * Wrap a tool's result for the `to` format: an OpenAI `tool` message, a Responses `function_call_output` item,
 * an Anthropic `tool_result` block (put it in a user message), a Gemini `functionResponse` part, or an MCP
 * `CallToolResult`. Strings are sent as is; anything else as JSON.
 */
export function toolResult<F extends Format>(result: unknown, to: F, options: ToolResultOptions = {}): ConvertedResult[F] {
  const text = typeof result === "string" ? result : (JSON.stringify(result) ?? String(result));
  const needId = () => {
    if (!options.id) throw new ToolShapeError(`a ${to} tool result needs the id of the call it answers: pass { id }.`);
    return options.id;
  };
  const written: { [K in Format]: () => ConvertedResult[K] } = {
    openai: () => ({ role: "tool", tool_call_id: needId(), content: options.isError ? `Error: ${text}` : text }),
    "openai-responses": () => ({ type: "function_call_output", call_id: needId(), output: options.isError ? `Error: ${text}` : text }),
    anthropic: () => ({ type: "tool_result", tool_use_id: needId(), content: text, ...(options.isError ? { is_error: true as const } : {}) }),
    gemini: () => {
      if (!options.name) throw new ToolShapeError(`a gemini tool result needs the tool's name: pass { name }.`);
      // Gemini wants an object; it reads `output` and `error` keys by convention.
      const response = options.isError ? { error: result } : isObject(result) ? result : { output: result };
      return { functionResponse: { ...(options.id === undefined ? {} : { id: options.id }), name: options.name, response } };
    },
    mcp: () => ({
      content: [{ type: "text", text }],
      ...(isObject(result) && !options.isError ? { structuredContent: result } : {}),
      ...(options.isError ? { isError: true as const } : {}),
    }),
  };
  const write = written[to];
  if (!write) throw new ToolShapeError(`unknown target format "${String(to)}". Use one of: ${FORMATS.join(", ")}.`);
  return write();
}

function describe(v: unknown): string {
  const text = JSON.stringify(v);
  return text === undefined ? String(v) : text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
