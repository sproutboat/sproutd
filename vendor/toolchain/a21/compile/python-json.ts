export type PythonJsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly PythonJsonValue[]
  | { readonly [key: string]: PythonJsonValue };

function isText(value: PythonJsonValue): value is string {
  return value !== undefined && value !== null && value === String(value);
}

function isNumber(value: PythonJsonValue): value is number {
  return Number.isFinite(value);
}

function quote(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += "\\\\";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code < 0x20 || code > 0x7e) out += code === 0x7f ? text[i] : `\\u${code.toString(16).padStart(4, "0")}`;
    else out += text[i];
  }
  return `${out}"`;
}

function write(value: PythonJsonValue, indent: number | undefined, depth: number): string {
  if (value === null || value === undefined) return "null";
  if (isText(value)) return quote(value);
  if (isNumber(value) || value === true || value === false) return String(value);
  const inner = indent === undefined ? "" : `\n${" ".repeat(indent * (depth + 1))}`;
  const outer = indent === undefined ? "" : `\n${" ".repeat(indent * depth)}`;
  const separator = indent === undefined ? ", " : `,${inner}`;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[${inner}${value.map((item) => write(item, indent, depth + 1)).join(separator)}${outer}]`;
  }
  const entries = Object.entries(value).filter((entry) => entry[1] !== undefined);
  if (entries.length === 0) return "{}";
  return `{${inner}${entries.map(([key, item]) => `${quote(key)}: ${write(item, indent, depth + 1)}`).join(separator)}${outer}}`;
}

/** `json.dumps(value)` or `json.dumps(value, indent=N)` of Python's standard library: its separators and ASCII escapes, which readers of the scan's output (requalify greps `"status": "abi_rejected"`) depend on. */
export function pythonJson(value: PythonJsonValue, indent?: number): string {
  return write(value, indent, 0);
}
