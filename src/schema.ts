/** A JSON Schema object. Kept loose on purpose: tool schemas come from everywhere. */
export type JsonSchema = { [key: string]: unknown };

type Warn = (message: string) => void;

const isObject = (v: unknown): v is JsonSchema => typeof v === "object" && v !== null && !Array.isArray(v);

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

const NUMERIC_KEYS = ["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties", "minimum", "maximum"];

/**
 * Read a schema written in Gemini's OpenAPI subset (uppercase types, `nullable`, numbers as strings)
 * or plain JSON Schema, and return plain JSON Schema.
 */
export function fromGeminiSchema(schema: unknown): JsonSchema {
  const walk = (s: unknown): unknown => {
    if (Array.isArray(s)) return s.map(walk);
    if (!isObject(s)) return s;
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(s)) {
      if (k === "type" && typeof v === "string") out.type = v.toLowerCase();
      else if (k === "type" && Array.isArray(v)) out.type = v.map((t) => (typeof t === "string" ? t.toLowerCase() : t));
      else if (k === "properties" && isObject(v)) out.properties = Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, walk(ps)]));
      else if (NUMERIC_KEYS.includes(k) && typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) out[k] = Number(v);
      else if (k === "propertyOrdering" || k === "nullable") continue;
      else out[k] = walk(v);
    }
    if (s.nullable === true) {
      if (typeof out.type === "string") out.type = [out.type, "null"];
      else if (Array.isArray(out.anyOf)) out.anyOf = [...out.anyOf, { type: "null" }];
      if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
    }
    if (out.format === "enum") delete out.format;
    return out;
  };
  return walk(clone(schema)) as JsonSchema;
}

/** What a local `$ref` (`#`, `#/$defs/x`, `#/properties/a/anyOf/0`) points to, or `undefined`. */
export function resolveRef(root: JsonSchema, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    const raw = part.replace(/~1/g, "/").replace(/~0/g, "~");
    let key = raw;
    try {
      // A pointer in a URI fragment is percent-encoded: `Partial<Foo>` is written `Partial%3CFoo%3E`.
      key = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      // Not percent-encoded after all.
    }
    if (typeof node !== "object" || node === null) return undefined;
    const parent = node as Record<string, unknown>;
    node = Object.hasOwn(parent, key) ? parent[key] : Object.hasOwn(parent, raw) ? parent[raw] : undefined;
  }
  return node;
}

/** Keywords that describe a schema without restricting it. */
const ANNOTATIONS = new Set(["title", "description", "default", "example", "examples", "$comment", "$schema", "$id"]);

/**
 * Fold `allOf` into the schema that holds it: `properties` and `required` are combined, the schema's own keywords
 * win over the parts' ones. `conflicts` lists keywords the parts disagree on, where only one value could be kept.
 */
export function mergeAllOf(schema: JsonSchema, resolve: (part: JsonSchema) => JsonSchema = (p) => p): { merged: JsonSchema; conflicts: string[] } {
  const { allOf, ...rest } = schema;
  const conflicts = new Set<string>();
  const merged: JsonSchema = {};
  const properties: JsonSchema = {};
  const required = new Set<unknown>();
  let hasProperties = false;
  const add = (part: JsonSchema, own: boolean) => {
    for (const [k, v] of Object.entries(part)) {
      if (k === "properties" && isObject(v)) {
        hasProperties = true;
        Object.assign(properties, v);
      } else if (k === "required" && Array.isArray(v)) {
        for (const name of v) required.add(name);
      } else {
        if (k in merged && !ANNOTATIONS.has(k) && k !== "additionalProperties" && JSON.stringify(merged[k]) !== JSON.stringify(v)) conflicts.add(k);
        if (own || !(k in merged)) merged[k] = v;
      }
    }
  };
  for (const p of Array.isArray(allOf) ? allOf.filter(isObject) : []) {
    let part = resolve(p);
    if (Array.isArray(part.allOf)) {
      const inner = mergeAllOf(part, resolve);
      for (const k of inner.conflicts) conflicts.add(k);
      part = inner.merged;
    }
    add(part, false);
  }
  add(rest, true);
  if (hasProperties) merged.properties = properties;
  if (required.size > 0) merged.required = [...required];
  if (merged.type === undefined && (hasProperties || required.size > 0)) merged.type = "object";
  return { merged, conflicts: [...conflicts] };
}

/** Replace every `$ref` with the definition it points to. Recursive references stop after one level. */
export function inlineRefs(schema: JsonSchema, warn: Warn): JsonSchema {
  const resolve = (ref: string): unknown => resolveRef(schema, ref);
  const walk = (s: unknown, stack: readonly string[]): unknown => {
    if (Array.isArray(s)) return s.map((x) => walk(x, stack));
    if (!isObject(s)) return s;
    if (typeof s.$ref === "string") {
      const ref = s.$ref;
      const target = resolve(ref);
      if (target === undefined) {
        warn(`could not resolve $ref "${ref}"; replaced it with an empty schema.`);
        return {};
      }
      if (stack.includes(ref)) {
        warn(`recursive $ref "${ref}" can't be inlined; the nested copy was replaced with { type: "object" }.`);
        return { type: "object", ...(typeof s.description === "string" ? { description: s.description } : {}) };
      }
      const { $ref: _, ...siblings } = s;
      return walk({ ...(target as JsonSchema), ...siblings }, [...stack, ref]);
    }
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(s)) {
      if (k === "$defs" || k === "definitions") continue;
      out[k] = k === "properties" && isObject(v) ? Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, walk(ps, stack)])) : walk(v, stack);
    }
    return out;
  };
  return walk(schema, []) as JsonSchema;
}

const GEMINI_KEYS = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "maxItems",
  "minItems",
  "properties",
  "required",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "pattern",
  "example",
  "anyOf",
  "propertyOrdering",
  "default",
  "items",
  "minimum",
  "maximum",
]);
const SILENT_DROP = new Set(["$schema", "$id", "$comment", "additionalProperties", "examples", "readOnly", "writeOnly", "deprecated"]);
const GEMINI_FORMATS: Record<string, readonly string[]> = {
  string: ["enum", "date-time"],
  number: ["float", "double"],
  integer: ["int32", "int64"],
};

/** Keywords that only apply to one type, to split `type: ["string", "array"]` into `anyOf` branches. */
const TYPE_KEYS: Record<string, readonly string[]> = {
  array: ["items", "minItems", "maxItems"],
  object: ["properties", "required", "minProperties", "maxProperties", "propertyOrdering", "additionalProperties"],
};

export interface GeminiSchemaOptions {
  /** Write types as `"STRING"`, `"OBJECT"`... like the Google SDK's `Type` enum. Default `false`. */
  upperCaseTypes?: boolean;
}

/** Convert JSON Schema to the OpenAPI 3.0 subset Gemini's `parameters` field accepts. */
export function toGeminiSchema(schema: JsonSchema, warn: Warn, options: GeminiSchemaOptions = {}): JsonSchema {
  const inlined = inlineRefs(clone(schema), warn);
  const typeName = (t: string) => (options.upperCaseTypes ? t.toUpperCase() : t);
  const dropped = new Set<string>();

  const walk = (s: unknown, path: string): JsonSchema => {
    if (!isObject(s)) return {};
    let src: JsonSchema = { ...s };

    if (Array.isArray(src.allOf)) {
      const { merged, conflicts } = mergeAllOf(src);
      src = merged;
      if (conflicts.length > 0) warn(`${path}: allOf parts disagree on ${conflicts.join(", ")}; only one value was kept.`);
    }
    if (Array.isArray(src.oneOf)) {
      src.anyOf = [...((src.anyOf as unknown[] | undefined) ?? []), ...src.oneOf];
      delete src.oneOf;
      warn(`${path}: oneOf became anyOf (Gemini has no oneOf), so "exactly one" is no longer enforced.`);
    }
    if ("const" in src) {
      if (typeof src.const === "string") src.enum = [src.const];
      else warn(`${path}: const ${JSON.stringify(src.const)} dropped (Gemini only supports string enums).`);
      delete src.const;
    }
    if (src.examples !== undefined && src.example === undefined && Array.isArray(src.examples)) src.example = src.examples[0];

    const out: JsonSchema = {};
    let type = src.type;
    let nullable = src.nullable === true;
    if (Array.isArray(type)) {
      const types = type.filter((t) => t !== "null");
      nullable ||= types.length < type.length;
      if (types.length === 1) type = types[0];
      else {
        type = undefined;
        if (types.length > 1 && src.anyOf === undefined) {
          // Keywords that only fit one of the types move into its branch: an array branch without `items` is rejected.
          src.anyOf = types.map((t) => {
            const branch: JsonSchema = { type: t };
            for (const k of TYPE_KEYS[String(t)] ?? []) if (src[k] !== undefined) branch[k] = src[k];
            return branch;
          });
          for (const t of types) for (const k of TYPE_KEYS[String(t)] ?? []) delete src[k];
        }
      }
    }
    if (type === "null") {
      nullable = true;
      type = undefined;
    }

    for (const [k, v] of Object.entries(src)) {
      if (k === "type" || k === "nullable") continue;
      if (k === "properties" && isObject(v)) {
        out.properties = Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, walk(ps, `${path}.${p}`)]));
      } else if (k === "items") {
        out.items = Array.isArray(v) ? walk(v[0], `${path}[]`) : walk(v, `${path}[]`);
        if (Array.isArray(v)) warn(`${path}: tuple "items" became a single item schema.`);
      } else if (k === "anyOf" && Array.isArray(v)) {
        const options = v.filter((x) => !(isObject(x) && x.type === "null"));
        if (options.length < v.length) nullable = true;
        if (options.length === 1) {
          // The outer title and description say what this field is for, so they win over the inner type's own.
          for (const [ik, iv] of Object.entries(walk(options[0], path))) if (!ANNOTATIONS.has(ik) || src[ik] === undefined) out[ik] = iv;
        } else out.anyOf = options.map((x, i) => walk(x, `${path}|${i}`));
      } else if (k === "enum" && Array.isArray(v)) {
        const strings = v.filter((x) => x !== null);
        if (v.includes(null)) nullable = true;
        if (strings.every((x) => typeof x === "string")) {
          out.enum = strings;
          if (type === undefined) type = "string";
          if (type === "string") out.format = "enum";
        } else {
          warn(`${path}: non-string enum ${JSON.stringify(v)} dropped (Gemini only supports string enums).`);
        }
      } else if (k === "format" && typeof v === "string") {
        const allowed = GEMINI_FORMATS[String(type)] ?? [];
        if (allowed.includes(v)) out.format = v;
        else warn(`${path}: format "${v}" dropped (Gemini supports ${allowed.length ? allowed.join(", ") : "no formats"} for ${String(type)}).`);
      } else if (k === "exclusiveMinimum" || k === "exclusiveMaximum") {
        if (typeof v === "number") out[k === "exclusiveMinimum" ? "minimum" : "maximum"] = v;
        warn(`${path}: ${k} became an inclusive bound.`);
      } else if (GEMINI_KEYS.has(k)) {
        if (!(k in out)) out[k] = v;
      } else if (!SILENT_DROP.has(k)) {
        dropped.add(k);
      } else if (k === "additionalProperties" && isObject(v)) {
        warn(`${path}: additionalProperties with a schema (a free-form map) can't be expressed for Gemini and was dropped.`);
      }
    }
    if (nullable) out.nullable = true;
    if (type !== undefined) {
      // Put `type` first so converted schemas read naturally.
      const rest = { ...out };
      for (const k of Object.keys(out)) delete out[k];
      Object.assign(out, { type: typeName(String(type)) }, rest);
    }
    if (type === "object" && !isObject(out.properties) && out.anyOf === undefined) {
      warn(`${path}: an object without "properties" may be rejected by Gemini. Describe its fields, or use { jsonSchema: true }.`);
    }
    if (Array.isArray(out.required) && isObject(out.properties)) {
      const props = out.properties;
      out.required = (out.required as string[]).filter((r) => Object.hasOwn(props, r));
      if ((out.required as string[]).length === 0) delete out.required;
    }
    return out;
  };

  const result = walk(inlined, "parameters");
  if (dropped.size > 0) warn(`dropped keywords Gemini doesn't support: ${[...dropped].sort().join(", ")}.`);
  return result;
}

/**
 * Make a schema valid for OpenAI strict mode: every object gets `additionalProperties: false`
 * and lists all its properties as required; properties that were optional become nullable.
 */
export function toStrictSchema(schema: JsonSchema, warn: Warn): JsonSchema {
  const root = clone(schema);
  const walk = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((x) => walk(x, path));
    if (!isObject(node)) return node;
    let s = node;
    if (Array.isArray(s.allOf)) {
      // Strict mode has no allOf, and parts that each say `additionalProperties: false` would reject one another.
      const { merged, conflicts } = mergeAllOf(s, refResolver(root));
      s = merged;
      if (conflicts.length > 0) warn(`${path}: allOf parts disagree on ${conflicts.join(", ")}; only one value was kept.`);
    }
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(s)) {
      if (k === "properties" && isObject(v)) {
        out.properties = Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, walk(ps, `${path}.${p}`)]));
      } else if (k === "$defs" || k === "definitions") {
        out[k] = isObject(v) ? Object.fromEntries(Object.entries(v).map(([d, ds]) => [d, walk(ds, `#/${k}/${d}`)])) : v;
      } else if (k === "items" || k === "anyOf" || k === "oneOf" || k === "not" || k === "prefixItems") {
        out[k] = walk(v, `${path}[]`);
      } else out[k] = v;
    }
    const isObj = out.type === "object" || (Array.isArray(out.type) && out.type.includes("object")) || isObject(out.properties);
    if (isObj) {
      const props = isObject(out.properties) ? out.properties : {};
      out.properties = props;
      if (isObject(out.additionalProperties)) {
        warn(`${path}: additionalProperties with a schema isn't allowed in strict mode; set to false.`);
      }
      out.additionalProperties = false;
      const required = new Set(Array.isArray(out.required) ? (out.required as string[]) : []);
      for (const [name, prop] of Object.entries(props)) {
        if (!required.has(name)) props[name] = makeNullable(prop);
      }
      out.required = Object.keys(props);
    }
    if (Array.isArray(out.oneOf)) {
      out.anyOf = [...((out.anyOf as unknown[] | undefined) ?? []), ...out.oneOf];
      delete out.oneOf;
      warn(`${path}: oneOf became anyOf (strict mode doesn't support oneOf).`);
    }
    return out;
  };
  return walk(root, "parameters") as JsonSchema;
}

/** Follows `$ref`s for {@link mergeAllOf}, one level deep: `$ref`s inside the definition stay. */
export function refResolver(root: JsonSchema): (part: JsonSchema) => JsonSchema {
  return (part) => {
    let out = part;
    const seen = new Set<string>();
    while (typeof out.$ref === "string" && !seen.has(out.$ref)) {
      const target = resolveRef(root, out.$ref);
      if (!isObject(target)) break;
      seen.add(out.$ref);
      const { $ref: _, ...siblings } = out;
      out = { ...target, ...siblings };
    }
    return out;
  };
}

function makeNullable(prop: unknown): unknown {
  if (!isObject(prop)) return prop;
  // `const` rules out null whatever `type` says, so it needs a branch of its own.
  if (prop.const !== undefined && prop.const !== null) return { anyOf: [prop, { type: "null" }] };
  if (typeof prop.type === "string") {
    const out: JsonSchema = { ...prop, type: prop.type === "null" ? "null" : [prop.type, "null"] };
    if (Array.isArray(prop.enum) && !prop.enum.includes(null)) out.enum = [...prop.enum, null];
    return out;
  }
  if (Array.isArray(prop.type)) {
    const out: JsonSchema = prop.type.includes("null") ? { ...prop } : { ...prop, type: [...prop.type, "null"] };
    if (Array.isArray(prop.enum) && !prop.enum.includes(null)) out.enum = [...prop.enum, null];
    return out;
  }
  if (Array.isArray(prop.anyOf)) {
    return prop.anyOf.some((x) => isObject(x) && x.type === "null") ? prop : { ...prop, anyOf: [...prop.anyOf, { type: "null" }] };
  }
  return { anyOf: [prop, { type: "null" }] };
}
