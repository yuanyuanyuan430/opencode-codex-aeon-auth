// OpenAI json_schema structured output validation and non-strict fallback directives.
const VALID_JSON_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"])
const STRICT_UNSUPPORTED_KEYWORDS = [
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentSchemas",
  "dependentRequired",
  "patternProperties",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
  "minProperties",
  "maxProperties",
]

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v))
}

function formatSchemaContext(pathParts) {
  if (!pathParts.length) return "()"
  return `(${pathParts.map((p) => `'${String(p)}'`).join(", ")}${pathParts.length === 1 ? "," : ""})`
}

export function validateBasicJsonSchema(schema, name = "json_schema", param = "text.format.schema") {
  if (!isPlainObject(schema)) {
    return {
      valid: false,
      param,
      code: "invalid_json_schema",
      message: `Invalid schema for response_format '${name}': 'schema' is required to be a JSON object.`,
    }
  }

  const seen = new WeakSet()
  const walk = (node, pathParts, depth) => {
    if (depth > 64) {
      return `In context=${formatSchemaContext(pathParts)}, schema nesting depth exceeded limit.`
    }
    if (!isPlainObject(node)) {
      return `In context=${formatSchemaContext(pathParts)}, schema node must be a JSON object.`
    }
    if (seen.has(node)) return null
    seen.add(node)

    if (node.type !== undefined) {
      if (typeof node.type === "string") {
        if (!VALID_JSON_SCHEMA_TYPES.has(node.type)) {
          return `In context=${formatSchemaContext(pathParts)}, invalid schema keyword: unknown type '${node.type}'.`
        }
      } else if (Array.isArray(node.type)) {
        if (node.type.length === 0) {
          return `In context=${formatSchemaContext(pathParts)}, 'type' array must not be empty.`
        }
        for (const t of node.type) {
          if (typeof t !== "string" || !VALID_JSON_SCHEMA_TYPES.has(t)) {
            return `In context=${formatSchemaContext(pathParts)}, invalid schema keyword: unknown type '${String(t)}'.`
          }
        }
      } else {
        return `In context=${formatSchemaContext(pathParts)}, 'type' must be a string or array of strings.`
      }
    }

    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) {
        return `In context=${formatSchemaContext(pathParts)}, 'properties' must be an object.`
      }
      for (const [key, propSchema] of Object.entries(node.properties)) {
        if (typeof propSchema === "boolean") continue
        const err = walk(propSchema, [...pathParts, "properties", key], depth + 1)
        if (err) return err
      }
    }

    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some((k) => typeof k !== "string")) {
        return `In context=${formatSchemaContext(pathParts)}, 'required' must be an array of strings.`
      }
    }

    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
      const err = walk(node.additionalProperties, [...pathParts, "additionalProperties"], depth + 1)
      if (err) return err
    }

    if (node.items !== undefined && typeof node.items !== "boolean") {
      if (Array.isArray(node.items)) {
        for (let i = 0; i < node.items.length; i++) {
          if (typeof node.items[i] === "boolean") continue
          const err = walk(node.items[i], [...pathParts, "items", String(i)], depth + 1)
          if (err) return err
        }
      } else {
        const err = walk(node.items, [...pathParts, "items"], depth + 1)
        if (err) return err
      }
    }

    if (node.prefixItems !== undefined) {
      if (!Array.isArray(node.prefixItems)) {
        return `In context=${formatSchemaContext(pathParts)}, 'prefixItems' must be an array.`
      }
      for (let i = 0; i < node.prefixItems.length; i++) {
        if (typeof node.prefixItems[i] === "boolean") continue
        const err = walk(node.prefixItems[i], [...pathParts, "prefixItems", String(i)], depth + 1)
        if (err) return err
      }
    }

    for (const kw of ["anyOf", "oneOf", "allOf"]) {
      if (node[kw] !== undefined) {
        if (!Array.isArray(node[kw]) || node[kw].length === 0) {
          return `In context=${formatSchemaContext(pathParts)}, '${kw}' must be a non-empty array.`
        }
        for (let i = 0; i < node[kw].length; i++) {
          if (typeof node[kw][i] === "boolean") continue
          const err = walk(node[kw][i], [...pathParts, kw, String(i)], depth + 1)
          if (err) return err
        }
      }
    }

    for (const defsKey of ["$defs", "definitions"]) {
      if (node[defsKey] !== undefined) {
        if (!isPlainObject(node[defsKey])) {
          return `In context=${formatSchemaContext(pathParts)}, '${defsKey}' must be an object.`
        }
        for (const [defName, defSchema] of Object.entries(node[defsKey])) {
          if (typeof defSchema === "boolean") continue
          const err = walk(defSchema, [...pathParts, defsKey, defName], depth + 1)
          if (err) return err
        }
      }
    }

    return null
  }

  const errMsg = walk(schema, [], 0)
  if (errMsg) {
    return {
      valid: false,
      param,
      code: "invalid_json_schema",
      message: `Invalid schema for response_format '${name}': ${errMsg}`,
    }
  }
  return { valid: true }
}

/**
 * Checks whether a valid JSON Schema satisfies Codex Cloud / OpenAI strict
 * AddUserMessage.outputSchema rules (root object, additionalProperties: false,
 * every property listed in required at every nested level).
 */
export function isStrictCompatibleJsonSchema(schema) {
  if (!isPlainObject(schema)) return false
  if (schema.type !== "object") return false

  const seen = new WeakSet()
  const check = (node, depth) => {
    if (depth > 64 || !isPlainObject(node)) return false
    if (seen.has(node)) return true
    seen.add(node)

    for (const kw of STRICT_UNSUPPORTED_KEYWORDS) {
      if (node[kw] !== undefined) return false
    }

    const isObjectType =
      node.type === "object" ||
      (Array.isArray(node.type) && node.type.includes("object")) ||
      node.properties !== undefined

    if (isObjectType) {
      if (node.additionalProperties !== false) return false
      if (isPlainObject(node.properties)) {
        const propKeys = Object.keys(node.properties)
        if (!Array.isArray(node.required)) return false
        const reqSet = new Set(node.required)
        for (const k of propKeys) {
          if (!reqSet.has(k)) return false
        }
        for (const k of reqSet) {
          if (!(k in node.properties)) return false
        }
        for (const propSchema of Object.values(node.properties)) {
          if (!check(propSchema, depth + 1)) return false
        }
      } else if (node.required !== undefined && (!Array.isArray(node.required) || node.required.length > 0)) {
        return false
      }
    }

    if (node.items !== undefined) {
      if (Array.isArray(node.items)) {
        for (const item of node.items) {
          if (!check(item, depth + 1)) return false
        }
      } else if (!check(node.items, depth + 1)) {
        return false
      }
    }

    if (Array.isArray(node.prefixItems)) {
      for (const item of node.prefixItems) {
        if (!check(item, depth + 1)) return false
      }
    }

    for (const kw of ["anyOf", "allOf"]) {
      if (Array.isArray(node[kw])) {
        for (const branch of node[kw]) {
          if (!check(branch, depth + 1)) return false
        }
      }
    }

    for (const defsKey of ["$defs", "definitions"]) {
      if (isPlainObject(node[defsKey])) {
        for (const defSchema of Object.values(node[defsKey])) {
          if (!check(defSchema, depth + 1)) return false
        }
      }
    }

    return true
  }

  return check(schema, 0)
}

function buildNonStrictSchemaDirective(name, schema) {
  const label = name ? ` ("${name}")` : ""
  return (
    `[Output Format Requirement${label}]\n` +
    `Respond with ONLY a single valid JSON value conforming to the following JSON Schema. ` +
    `Do not wrap the response in markdown code fences or add any prose before or after the JSON. ` +
    `Preserve optional properties as optional: omit properties not listed in "required" unless needed.\n` +
    `JSON Schema:\n${JSON.stringify(schema)}`
  )
}

export function appendTurnInputInstruction(items, directive) {
  if (!directive || !Array.isArray(items) || items.length === 0) return items
  const cloned = items.map((item) =>
    item?.text && typeof item.text === "object" ? { ...item, text: { ...item.text } } : item,
  )
  for (let i = cloned.length - 1; i >= 0; i--) {
    if (cloned[i]?.text && typeof cloned[i].text.text === "string") {
      cloned[i].text.text = cloned[i].text.text
        ? `${cloned[i].text.text}\n\n${directive}`
        : directive
      return cloned
    }
  }
  cloned.push({ text: { text: directive } })
  return cloned
}

export function resolveOutputSchemaConfig(formatObj, { protocol = "responses", paramPath = "text.format.schema" } = {}) {
  if (!formatObj || typeof formatObj !== "object") {
    return { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: null, schemaMeta: null }
  }
  const name = typeof formatObj.name === "string" && formatObj.name.trim() ? formatObj.name.trim() : "json_schema"
  const strictExplicit = formatObj.strict === true ? true : formatObj.strict === false ? false : undefined
  const schema = formatObj.schema

  if (!isPlainObject(schema)) {
    return {
      outputSchema: undefined,
      nonStrictSchemaDirective: null,
      outputSchemaError: {
        httpStatus: 400,
        type: "invalid_request_error",
        code: "invalid_json_schema",
        param: paramPath,
        message: `Invalid schema for response_format '${name}': 'schema' is required to be a JSON object.`,
      },
      schemaMeta: null,
    }
  }

  if (strictExplicit === true) {
    return {
      outputSchema: schema,
      nonStrictSchemaDirective: null,
      outputSchemaError: null,
      schemaMeta: { name, strict: true, mode: "native_strict", incomingSchema: schema, upstreamOutputSchema: schema },
    }
  }

  const basic = validateBasicJsonSchema(schema, name, paramPath)
  if (!basic.valid) {
    return {
      outputSchema: undefined,
      nonStrictSchemaDirective: null,
      outputSchemaError: {
        httpStatus: 400,
        type: "invalid_request_error",
        code: basic.code,
        param: basic.param,
        message: basic.message,
      },
      schemaMeta: null,
    }
  }

  if (isStrictCompatibleJsonSchema(schema)) {
    return {
      outputSchema: schema,
      nonStrictSchemaDirective: null,
      outputSchemaError: null,
      schemaMeta: { name, strict: strictExplicit ?? false, mode: "native_strict_compatible", incomingSchema: schema, upstreamOutputSchema: schema },
    }
  }

  return {
    outputSchema: undefined,
    nonStrictSchemaDirective: buildNonStrictSchemaDirective(name, schema),
    outputSchemaError: null,
    schemaMeta: { name, strict: strictExplicit ?? false, mode: "prompt_non_strict", incomingSchema: schema, upstreamOutputSchema: null },
  }
}
