// Pure-JS Structured Output Enforcement: Deterministic JSON Repair & JSON Schema Validator

const REFUSAL_PATTERNS = [
  /^\s*(?:i(?:'m| am)\s+(?:very\s+)?sorry|sorry),?\s+(?:but\s+)?i\s+(?:can(?:'t|not)|am\s+unable|won't|will\s+not)\b/i,
  /^\s*i\s+(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:assist|help|fulfill|comply|complete|provide|generate|answer)\b/i,
  /^\s*as\s+an\s+ai(?:\s+(?:assistant|language\s+model))?,?\s+i\s+(?:can(?:'t|not)|do\s+not|don't|am\s+unable)\b/i,
  /^\s*i\s+(?:must\s+)?decline\s+(?:to\s+)?(?:assist|help|comply|fulfill|generate|provide)\b/i,
  /^\s*i\s+apologize,?\s+(?:but\s+)?i\s+(?:can(?:'t|not)|am\s+unable)\b/i,
  /\b(?:violates|against)\s+(?:my|our)\s+(?:safety|ethical|content|usage)\s+(?:policy|policies|guidelines)\b/i
];

function isRefusal(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  const trimmed = rawText.trim();
  if (!trimmed) return false;

  // If the text parses cleanly as a JSON object without an explicit refusal field, it's not a prose refusal
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && typeof obj.refusal === 'string' && obj.refusal.length > 0) {
        return true;
      }
      return false;
    } catch {
      // Fall through to pattern check
    }
  }

  for (let i = 0; i < REFUSAL_PATTERNS.length; i++) {
    if (REFUSAL_PATTERNS[i].test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips markdown code fences if present, handling both complete and unclosed fences.
 */
function stripCodeFences(text) {
  const closedFence = text.match(/```(?:json|JSON|javascript|js)?\s*\r?\n?([\s\S]*?)```/);
  if (closedFence) {
    return { text: closedFence[1].trim(), changed: true };
  }
  const openFence = text.match(/^\s*```(?:json|JSON|javascript|js)?\s*\r?\n?([\s\S]*)$/);
  if (openFence) {
    return { text: openFence[1].trim(), changed: true };
  }
  return { text, changed: false };
}

/**
 * Extracts the primary JSON candidate slice starting at the first '{' or '['.
 */
function extractJsonSlice(text) {
  const objIdx = text.indexOf('{');
  const arrIdx = text.indexOf('[');
  let startIdx = -1;
  if (objIdx !== -1 && arrIdx !== -1) {
    startIdx = Math.min(objIdx, arrIdx);
  } else {
    startIdx = Math.max(objIdx, arrIdx);
  }

  if (startIdx === -1) {
    return { text, changed: false };
  }

  let changed = startIdx > 0;
  const sliced = text.slice(startIdx);

  // Walk to find balanced end if one exists so trailing prose is stripped
  let inString = false;
  let escaped = false;
  let depth = 0;
  let endIdx = -1;

  for (let i = 0; i < sliced.length; i++) {
    const ch = sliced[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx !== -1 && endIdx < sliced.length - 1) {
    const trailing = sliced.slice(endIdx + 1).trim();
    if (trailing.length > 0) {
      changed = true;
    }
    return { text: sliced.slice(0, endIdx + 1), changed };
  }

  return { text: sliced.trimEnd(), changed };
}

function removeTrailingCommaFromTokens(tokens) {
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.trim() === '') continue;
    if (t === ',') {
      tokens.splice(i, 1);
      return true;
    }
    return false;
  }
  return false;
}

/**
 * String-aware single-pass deterministic JSON syntax repair.
 */
function sanitizeJsonStream(text) {
  const tokens = [];
  const stack = [];
  let inString = false;
  let escaped = false;
  let changed = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        tokens.push(ch);
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        tokens.push(ch);
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        tokens.push(ch);
        continue;
      }
      // Escape unescaped control characters inside strings
      if (ch === '\n') {
        tokens.push('\\n');
        changed = true;
        continue;
      }
      if (ch === '\r') {
        tokens.push('\\r');
        changed = true;
        continue;
      }
      if (ch === '\t') {
        tokens.push('\\t');
        changed = true;
        continue;
      }
      tokens.push(ch);
      continue;
    }

    // Strip // line comments outside strings
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      i = nl === -1 ? text.length - 1 : nl - 1;
      changed = true;
      continue;
    }

    // Strip /* ... */ block comments outside strings
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length - 1 : close + 1;
      changed = true;
      continue;
    }

    if (ch === '"') {
      inString = true;
      tokens.push(ch);
      continue;
    }

    if (ch === '{') {
      stack.push('}');
      tokens.push(ch);
      continue;
    }

    if (ch === '[') {
      stack.push(']');
      tokens.push(ch);
      continue;
    }

    if (ch === '}' || ch === ']') {
      if (removeTrailingCommaFromTokens(tokens)) {
        changed = true;
      }
      if (stack.length > 0) {
        const expected = stack[stack.length - 1];
        if (expected === ch) {
          stack.pop();
          tokens.push(ch);
        } else {
          // Close mismatched inner container before emitting or match
          while (stack.length > 0 && stack[stack.length - 1] !== ch) {
            tokens.push(stack.pop());
            changed = true;
          }
          if (stack.length > 0 && stack[stack.length - 1] === ch) {
            stack.pop();
            tokens.push(ch);
          } else {
            changed = true;
          }
        }
      } else {
        // Drop stray closing delimiter
        changed = true;
      }
      continue;
    }

    // Convert Python/JS literals outside strings
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      let end = i + 1;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
        end++;
      }
      const word = text.slice(i, end);
      if (word === 'True') {
        tokens.push('true');
        changed = true;
      } else if (word === 'False') {
        tokens.push('false');
        changed = true;
      } else if (word === 'None' || word === 'undefined') {
        tokens.push('null');
        changed = true;
      } else {
        tokens.push(word);
      }
      i = end - 1;
      continue;
    }

    tokens.push(ch);
  }

  if (inString) {
    if (escaped) {
      tokens.pop();
    }
    tokens.push('"');
    changed = true;
  }

  if (removeTrailingCommaFromTokens(tokens)) {
    changed = true;
  }

  while (stack.length > 0) {
    tokens.push(stack.pop());
    changed = true;
  }

  return { text: tokens.join(''), changed };
}

/**
 * Deterministic pure-JS JSON syntax repairer.
 */
function repairJson(rawText) {
  if (rawText !== null && typeof rawText === 'object') {
    const serialized = JSON.stringify(rawText);
    return {
      repairedText: serialized,
      parsed: rawText,
      wasRepaired: false
    };
  }

  if (typeof rawText !== 'string') {
    return {
      repairedText: '',
      parsed: null,
      wasRepaired: false
    };
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      repairedText: '',
      parsed: null,
      wasRepaired: false
    };
  }

  // Fast path: already valid JSON
  try {
    const parsed = JSON.parse(trimmed);
    return {
      repairedText: trimmed,
      parsed,
      wasRepaired: false
    };
  } catch {
    // Proceed to deterministic repair pipeline
  }

  let working = trimmed;
  let wasRepaired = false;

  const unfenced = stripCodeFences(working);
  if (unfenced.changed) {
    working = unfenced.text;
    wasRepaired = true;
  }

  const sliced = extractJsonSlice(working);
  if (sliced.changed) {
    working = sliced.text;
    wasRepaired = true;
  }

  const streamed = sanitizeJsonStream(working);
  if (streamed.changed) {
    working = streamed.text;
    wasRepaired = true;
  }

  try {
    const parsed = JSON.parse(working);
    return {
      repairedText: working,
      parsed,
      wasRepaired: wasRepaired || working !== trimmed
    };
  } catch {
    return {
      repairedText: working,
      parsed: null,
      wasRepaired: false
    };
  }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function getJsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value, expectedType) {
  const actual = getJsonType(value);
  if (expectedType === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (expectedType === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  return actual === expectedType;
}

/**
 * Zero-dependency pure-JS JSON Schema validator.
 */
function validateJsonSchema(data, schema, path = '$') {
  const errors = [];

  if (schema === undefined || schema === null || schema === true) {
    return { valid: true, errors };
  }
  if (schema === false) {
    errors.push(`${path}: schema is false (no value allowed)`);
    return { valid: false, errors };
  }
  if (typeof schema !== 'object') {
    return { valid: true, errors };
  }

  // const
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (!deepEqual(data, schema.const)) {
      errors.push(`${path}: value must equal constant ${JSON.stringify(schema.const)}`);
    }
  }

  // enum
  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((item) => deepEqual(data, item));
    if (!matched) {
      errors.push(`${path}: value must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  // type
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = allowedTypes.some((t) => matchesType(data, t));
    if (!typeOk) {
      errors.push(`${path}: expected type ${allowedTypes.join('|')}, got ${getJsonType(data)}`);
      return { valid: false, errors };
    }
  }

  // anyOf
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const anyMatch = schema.anyOf.some((sub) => validateJsonSchema(data, sub, path).valid);
    if (!anyMatch) {
      errors.push(`${path}: value does not match any schema in anyOf`);
    }
  }

  // oneOf
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (let i = 0; i < schema.oneOf.length; i++) {
      if (validateJsonSchema(data, schema.oneOf[i], path).valid) {
        matches++;
      }
    }
    if (matches !== 1) {
      errors.push(`${path}: value must match exactly one schema in oneOf (matched ${matches})`);
    }
  }

  // String constraints
  if (typeof data === 'string') {
    const codePointLen = [...data].length;
    if (typeof schema.minLength === 'number' && codePointLen < schema.minLength) {
      errors.push(`${path}: string length ${codePointLen} is less than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && codePointLen > schema.maxLength) {
      errors.push(`${path}: string length ${codePointLen} exceeds maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      try {
        const re = new RegExp(schema.pattern);
        if (!re.test(data)) {
          errors.push(`${path}: string does not match pattern /${schema.pattern}/`);
        }
      } catch {
        errors.push(`${path}: invalid schema regex pattern /${schema.pattern}/`);
      }
    }
  }

  // Number / Integer constraints
  if (typeof data === 'number' && Number.isFinite(data)) {
    if (typeof schema.minimum === 'number' && data < schema.minimum) {
      errors.push(`${path}: value ${data} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && data > schema.maximum) {
      errors.push(`${path}: value ${data} exceeds maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && data <= schema.exclusiveMinimum) {
      errors.push(`${path}: value ${data} must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && data >= schema.exclusiveMaximum) {
      errors.push(`${path}: value ${data} must be < ${schema.exclusiveMaximum}`);
    }
  }

  // Array constraints
  if (Array.isArray(data)) {
    if (typeof schema.minItems === 'number' && data.length < schema.minItems) {
      errors.push(`${path}: array length ${data.length} is less than minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && data.length > schema.maxItems) {
      errors.push(`${path}: array length ${data.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        for (let i = 0; i < data.length && i < schema.items.length; i++) {
          const res = validateJsonSchema(data[i], schema.items[i], `${path}[${i}]`);
          if (!res.valid) errors.push(...res.errors);
        }
      } else if (typeof schema.items === 'object') {
        for (let i = 0; i < data.length; i++) {
          const res = validateJsonSchema(data[i], schema.items, `${path}[${i}]`);
          if (!res.valid) errors.push(...res.errors);
        }
      }
    }
  }

  // Object constraints
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};

    if (Array.isArray(schema.required)) {
      for (let i = 0; i < schema.required.length; i++) {
        const reqKey = schema.required[i];
        if (!Object.prototype.hasOwnProperty.call(data, reqKey) || data[reqKey] === undefined) {
          errors.push(`${path}: missing required property '${reqKey}'`);
        }
      }
    }

    for (const key of Object.keys(data)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        const res = validateJsonSchema(data[key], props[key], `${path}.${key}`);
        if (!res.valid) errors.push(...res.errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property is not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const res = validateJsonSchema(data[key], schema.additionalProperties, `${path}.${key}`);
        if (!res.valid) errors.push(...res.errors);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Enforces OpenAI-compatible `response_format` (`json_object` / `json_schema`) with deterministic repair & refusal detection.
 */
function enforceStructuredOutput(rawText, responseFormat) {
  const refusal = isRefusal(rawText);

  if (!responseFormat || responseFormat.type === 'text') {
    return {
      valid: !refusal,
      data: null,
      text: typeof rawText === 'string' ? rawText : '',
      repaired: false,
      refusal,
      errors: refusal ? ['Model refused request'] : []
    };
  }

  const formatType = responseFormat.type;
  if (formatType !== 'json_object' && formatType !== 'json_schema') {
    return {
      valid: !refusal,
      data: null,
      text: typeof rawText === 'string' ? rawText : '',
      repaired: false,
      refusal,
      errors: refusal ? ['Model refused request'] : []
    };
  }

  if (refusal) {
    return {
      valid: false,
      data: null,
      text: typeof rawText === 'string' ? rawText : '',
      repaired: false,
      refusal: true,
      errors: ['Model refused structured output request']
    };
  }

  const { repairedText, parsed, wasRepaired } = repairJson(rawText);

  // Distinguish valid JSON literal `null` from syntax parse failure
  let parseSucceeded = parsed !== null;
  if (!parseSucceeded && repairedText) {
    try {
      JSON.parse(repairedText);
      parseSucceeded = true;
    } catch {
      parseSucceeded = false;
    }
  }

  if (!parseSucceeded) {
    return {
      valid: false,
      data: null,
      text: repairedText || (typeof rawText === 'string' ? rawText : ''),
      repaired: false,
      refusal: false,
      errors: ['Failed to parse valid JSON from model output']
    };
  }

  if (formatType === 'json_object') {
    const isPlainObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    if (!isPlainObject) {
      return {
        valid: false,
        data: parsed,
        text: repairedText,
        repaired: wasRepaired,
        refusal: false,
        errors: ['Expected top-level JSON object for response_format.type="json_object"']
      };
    }
    return {
      valid: true,
      data: parsed,
      text: repairedText,
      repaired: wasRepaired,
      refusal: false,
      errors: []
    };
  }

  // json_schema
  const schema =
    responseFormat.json_schema?.schema ||
    responseFormat.schema ||
    (responseFormat.json_schema && typeof responseFormat.json_schema === 'object' && !responseFormat.json_schema.name
      ? responseFormat.json_schema
      : null);

  const validation = validateJsonSchema(parsed, schema, '$');
  return {
    valid: validation.valid,
    data: parsed,
    text: repairedText,
    repaired: wasRepaired,
    refusal: false,
    errors: validation.errors
  };
}

module.exports = {
  repairJson,
  validateJsonSchema,
  enforceStructuredOutput,
  isRefusal
};
