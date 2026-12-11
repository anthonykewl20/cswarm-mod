// The one renderer for arbitrary values in refusals and error JSON (v0.1.16 audit W1-A F13):
// it never throws and never yields "[object Object]". No Node imports: hooks use it too.

const MAX_DEPTH = 40

const fnName = (value: Function): string => `[Function${value.name === '' ? '' : ` ${value.name}`}]`

/** An Error's text: its string message, else its non-string message rendered, else its name. */
function errorText(error: Error, seen: readonly object[], depth: number): unknown {
  let message: unknown
  try {
    message = error.message
  } catch {
    message = undefined
  }
  if (typeof message === 'string') {
    if (message === '[object Object]') return `${safeName(error)} (unprintable message)`
    return message === '' ? safeName(error) : message
  }
  if (message === undefined || message === null) return safeName(error)
  return plainAt(message, seen, depth)
}

function safeName(error: Error): string {
  try {
    return typeof error.name === 'string' && error.name !== '' ? error.name : 'Error'
  } catch {
    return 'Error'
  }
}

function fieldsOf(value: object, seen: readonly object[], depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    let item: unknown
    try {
      item = (value as Record<string, unknown>)[key]
    } catch {
      item = '[unreadable]'
    }
    const plain = plainAt(item, seen, depth)
    if (plain !== undefined) out[key] = plain
  }
  return out
}

function plainAt(value: unknown, seen: readonly object[], depth: number): unknown {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      return Number.isFinite(value) ? value : String(value)
    case 'bigint':
      return String(value)
    case 'symbol':
      return value.toString()
    case 'function':
      return fnName(value)
    case 'undefined':
      return undefined
  }
  if (value === null) return null
  const object = value as object
  if (seen.includes(object)) return '[Circular]'
  if (depth >= MAX_DEPTH) return '[Deep]'
  const next = [...seen, object]
  const inner = depth + 1
  if (object instanceof Error) return errorText(object, next, inner)
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? 'Invalid Date' : object.toISOString()
  if (object instanceof RegExp) return String(object)
  if (object instanceof Map) return [...object.entries()].map(([key, item]) => [plainAt(key, next, inner) ?? null, plainAt(item, next, inner) ?? null])
  if (object instanceof Set || Array.isArray(object)) return [...object].map(item => plainAt(item, next, inner) ?? null)
  let toJSON: unknown
  try {
    toJSON = (object as { toJSON?: unknown }).toJSON
  } catch {
    toJSON = undefined
  }
  if (typeof toJSON === 'function') {
    try {
      const json = (toJSON as () => unknown).call(object)
      if (json !== undefined && json !== object) return plainAt(json, next, inner)
    } catch {
      // A throwing toJSON falls back to the object's own fields.
    }
  }
  return fieldsOf(object, next, inner)
}

/**
 * A JSON-safe plain copy (v0.1.16): a cycle becomes "[Circular]", a BigInt its digits, an Error its
 * message, a Map its entries, a Set its values, a symbol or function its name, a Date its ISO text,
 * a class instance or null-prototype object its own fields; undefined in a list becomes null.
 */
export function plainCopy(value: unknown): unknown {
  try {
    return plainAt(value, [], 0)
  } catch {
    return '[unserializable]'
  }
}

/** Compact JSON for any value, clipped to `max` chars with "..."; never throws (v0.1.16). */
export function safeStringify(value: unknown, max = Infinity): string {
  let text: string
  try {
    text = JSON.stringify(plainCopy(value)) ?? 'undefined'
  } catch {
    text = '[unserializable]'
  }
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text
}

/** What a thrown value says: a string as is, an Error's safe message, anything else as compact JSON (v0.1.16). */
export function thrownText(error: unknown): string {
  if (typeof error === 'string') return error
  const plain = plainCopy(error)
  return typeof plain === 'string' ? plain : safeStringify(plain)
}
