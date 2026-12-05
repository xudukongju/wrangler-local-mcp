import crypto from "node:crypto";
import v8 from "node:v8";
import { formatBinarySummary, redactSecrets, redactString, truncateString } from "./sqlite-safe.js";

export interface DecodedPayload {
  format: "jsonb" | "json" | "v8" | "text" | "binary" | "null";
  value: unknown;
  byteLength?: number;
  truncated?: boolean;
}

/**
 * Pure JavaScript decoder for SQLite 3.45+ JSONB binary format.
 * Reference: https://sqlite.org/jsonb.html
 */
export function decodeSqliteJsonb(input: Uint8Array): unknown {
  const buf = input instanceof Buffer ? input : Buffer.from(input);
  if (buf.length === 0) {
    throw new Error("Empty JSONB payload");
  }

  const parsed = readJsonbElement(buf, 0);
  if (parsed.nextOffset !== buf.length) {
    throw new Error(`Trailing bytes in JSONB payload (${parsed.nextOffset} != ${buf.length})`);
  }
  return parsed.value;
}

function readJsonbHeader(buf: Buffer, offset: number): { type: number; payloadOffset: number; payloadSize: number } {
  if (offset >= buf.length) {
    throw new Error("Unexpected EOF reading JSONB header");
  }
  const header = buf[offset]!;
  const type = header & 0x0f;
  const sizeCode = (header >> 4) & 0x0f;

  if (sizeCode <= 11) {
    return { type, payloadOffset: offset + 1, payloadSize: sizeCode };
  }
  if (sizeCode === 12) {
    if (offset + 2 > buf.length) throw new Error("Truncated 1-byte JSONB size");
    return { type, payloadOffset: offset + 2, payloadSize: buf.readUInt8(offset + 1) };
  }
  if (sizeCode === 13) {
    if (offset + 3 > buf.length) throw new Error("Truncated 2-byte JSONB size");
    return { type, payloadOffset: offset + 3, payloadSize: buf.readUInt16BE(offset + 1) };
  }
  if (sizeCode === 14) {
    if (offset + 5 > buf.length) throw new Error("Truncated 4-byte JSONB size");
    return { type, payloadOffset: offset + 5, payloadSize: buf.readUInt32BE(offset + 1) };
  }
  if (offset + 9 > buf.length) throw new Error("Truncated 8-byte JSONB size");
  const big = buf.readBigUInt64BE(offset + 1);
  return { type, payloadOffset: offset + 9, payloadSize: Number(big) };
}

function unescapeJson5Text(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    switch (next) {
      case "n":
        out += "\n";
        i += 1;
        break;
      case "r":
        out += "\r";
        i += 1;
        break;
      case "t":
        out += "\t";
        i += 1;
        break;
      case "b":
        out += "\b";
        i += 1;
        break;
      case "f":
        out += "\f";
        i += 1;
        break;
      case "v":
        out += "\v";
        i += 1;
        break;
      case "0":
        out += "\0";
        i += 1;
        break;
      case "'":
      case '"':
      case "\\":
      case "/":
        out += next;
        i += 1;
        break;
      case "x": {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 3;
        } else {
          out += "\\x";
          i += 1;
        }
        break;
      }
      case "u": {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          out += "\\u";
          i += 1;
        }
        break;
      }
      case "\n":
        i += 1;
        break;
      case "\r":
        i += raw[i + 2] === "\n" ? 2 : 1;
        break;
      default:
        out += next;
        i += 1;
        break;
    }
  }
  return out;
}

function readJsonbElement(buf: Buffer, offset: number): { value: unknown; nextOffset: number } {
  const { type, payloadOffset, payloadSize } = readJsonbHeader(buf, offset);
  const endOffset = payloadOffset + payloadSize;
  if (endOffset > buf.length) {
    throw new Error(`JSONB element payload exceeds buffer (${endOffset} > ${buf.length})`);
  }

  switch (type) {
    case 0: // NULL
      return { value: null, nextOffset: endOffset };
    case 1: // TRUE
      return { value: true, nextOffset: endOffset };
    case 2: // FALSE
      return { value: false, nextOffset: endOffset };
    case 3: // INT (canonical JSON integer ASCII)
    case 4: {
      // INT5 (JSON5 hex/signed integer ASCII)
      const text = buf.subarray(payloadOffset, endOffset).toString("utf8");
      const num = Number(text);
      return { value: Number.isNaN(num) ? text : num, nextOffset: endOffset };
    }
    case 5: // FLOAT
    case 6: {
      // FLOAT5
      const text = buf.subarray(payloadOffset, endOffset).toString("utf8");
      const num = Number(text);
      return { value: Number.isNaN(num) ? text : num, nextOffset: endOffset };
    }
    case 7: // TEXT (plain UTF-8, no escapes)
    case 10: // TEXTRAW (raw UTF-8)
      return { value: buf.subarray(payloadOffset, endOffset).toString("utf8"), nextOffset: endOffset };
    case 8: {
      // TEXTJ (RFC 8259 JSON escapes)
      const raw = buf.subarray(payloadOffset, endOffset).toString("utf8");
      return { value: JSON.parse(`"${raw}"`) as string, nextOffset: endOffset };
    }
    case 9: {
      // TEXT5 (JSON5 escapes)
      const raw = buf.subarray(payloadOffset, endOffset).toString("utf8");
      return { value: unescapeJson5Text(raw), nextOffset: endOffset };
    }
    case 11: {
      // ARRAY
      const arr: unknown[] = [];
      let cursor = payloadOffset;
      while (cursor < endOffset) {
        const el = readJsonbElement(buf, cursor);
        arr.push(el.value);
        cursor = el.nextOffset;
      }
      if (cursor !== endOffset) {
        throw new Error("Misaligned JSONB array boundary");
      }
      return { value: arr, nextOffset: endOffset };
    }
    case 12: {
      // OBJECT
      const obj: Record<string, unknown> = {};
      let cursor = payloadOffset;
      while (cursor < endOffset) {
        const keyEl = readJsonbElement(buf, cursor);
        const valEl = readJsonbElement(buf, keyEl.nextOffset);
        obj[String(keyEl.value)] = valEl.value;
        cursor = valEl.nextOffset;
      }
      if (cursor !== endOffset) {
        throw new Error("Misaligned JSONB object boundary");
      }
      return { value: obj, nextOffset: endOffset };
    }
    default:
      throw new Error(`Unsupported JSONB type code: ${type}`);
  }
}

function normalizeJsValue(value: unknown, depth = 0): unknown {
  if (depth > 12) {
    return "[MAX_DEPTH]";
  }
  if (value === null || value === undefined) {
    return value ?? null;
  }
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (value instanceof Uint8Array) {
    return formatBinarySummary(value);
  }
  if (value instanceof ArrayBuffer) {
    return formatBinarySummary(new Uint8Array(value));
  }
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) {
      out[String(k)] = normalizeJsValue(v, depth + 1);
    }
    return out;
  }
  if (value instanceof Set) {
    return Array.from(value.values()).map((item) => normalizeJsValue(item, depth + 1));
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeJsValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeJsValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function isLikelyPrintableUtf8(buf: Uint8Array): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  let suspicious = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const byte = sample[i]!;
    if (byte === 0) {
      return false;
    }
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      suspicious += 1;
    }
  }
  if (sample.length > 0 && suspicious / sample.length > 0.05) {
    return false;
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    decoder.decode(sample);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decode Wrangler 4.118+ observability `spans.attributes` (SQLite JSONB in production,
 * with clean fallbacks for plain JSON text, V8 serialization, or binary summaries).
 */
export function decodeSpanAttributes(raw: unknown, redact = true): DecodedPayload {
  if (raw === null || raw === undefined) {
    return { format: "null", value: null };
  }

  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return { format: "json", value: redact ? redactSecrets(parsed) : parsed };
    } catch {
      return { format: "text", value: redact ? redactString(raw) : raw };
    }
  }

  if (raw instanceof Uint8Array) {
    // 1. Primary format verified in Wrangler 4.118+: SQLite JSONB
    try {
      const decoded = decodeSqliteJsonb(raw);
      return {
        format: "jsonb",
        value: redact ? redactSecrets(decoded) : decoded,
        byteLength: raw.byteLength,
      };
    } catch {
      // Try next decoder
    }

    // 2. V8 structured clone fallback (header 0xFF)
    if (raw.length >= 2 && raw[0] === 0xff) {
      try {
        const decoded = normalizeJsValue(v8.deserialize(Buffer.from(raw)));
        return {
          format: "v8",
          value: redact ? redactSecrets(decoded) : decoded,
          byteLength: raw.byteLength,
        };
      } catch {
        // Try next decoder
      }
    }

    // 3. Plain UTF-8 JSON / text fallback
    if (isLikelyPrintableUtf8(raw)) {
      const text = Buffer.from(raw).toString("utf8");
      try {
        const parsed = JSON.parse(text) as unknown;
        return {
          format: "json",
          value: redact ? redactSecrets(parsed) : parsed,
          byteLength: raw.byteLength,
        };
      } catch {
        return {
          format: "text",
          value: redact ? redactString(truncateString(text)) : truncateString(text),
          byteLength: raw.byteLength,
        };
      }
    }

    return {
      format: "binary",
      value: formatBinarySummary(raw),
      byteLength: raw.byteLength,
    };
  }

  return { format: "json", value: redact ? redactSecrets(raw) : raw };
}

/**
 * Decode Durable Object `_cf_KV` / `_cf_METADATA` value BLOBs (V8 structured clone `0xFF 0x0F...`).
 */
export function decodeDoKvValue(raw: unknown, keyName?: string, redact = true): DecodedPayload {
  if (raw === null || raw === undefined) {
    return { format: "null", value: null };
  }

  if (raw instanceof Uint8Array) {
    // Primary format for Miniflare/workerd `_cf_KV`: V8 serialization (`ff 0f ...`)
    if (raw.length >= 2 && raw[0] === 0xff) {
      try {
        const deserialized = v8.deserialize(Buffer.from(raw));
        const normalized = normalizeJsValue(deserialized);
        return {
          format: "v8",
          value: redact ? redactSecrets(normalized, keyName) : normalized,
          byteLength: raw.byteLength,
        };
      } catch {
        // Fall through
      }
    }

    // Secondary: SQLite JSONB
    try {
      const decoded = decodeSqliteJsonb(raw);
      return {
        format: "jsonb",
        value: redact ? redactSecrets(decoded, keyName) : decoded,
        byteLength: raw.byteLength,
      };
    } catch {
      // Fall through
    }

    if (isLikelyPrintableUtf8(raw)) {
      const text = Buffer.from(raw).toString("utf8");
      try {
        const parsed = JSON.parse(text) as unknown;
        return {
          format: "json",
          value: redact ? redactSecrets(parsed, keyName) : parsed,
          byteLength: raw.byteLength,
        };
      } catch {
        const safeText = redact ? redactSecrets(text, keyName) : text;
        return {
          format: "text",
          value: typeof safeText === "string" ? truncateString(safeText) : safeText,
          byteLength: raw.byteLength,
        };
      }
    }

    return {
      format: "binary",
      value: formatBinarySummary(raw),
      byteLength: raw.byteLength,
    };
  }

  if (typeof raw === "string") {
    return { format: "text", value: redact ? redactSecrets(raw, keyName) : raw };
  }

  return { format: "json", value: redact ? redactSecrets(raw, keyName) : raw };
}

/**
 * Safely decode a Miniflare KV blob file without dumping large/binary payloads into context.
 */
export function decodeKvBlob(
  buf: Uint8Array,
  options: { maxBytes?: number; redact?: boolean; keyName?: string; totalByteLength?: number } = {}
): DecodedPayload {
  const maxBytes = options.maxBytes ?? 16384;
  const redact = options.redact ?? true;
  const byteLength = options.totalByteLength ?? buf.byteLength;
  const isPartialRead = byteLength > buf.byteLength;

  if (!isLikelyPrintableUtf8(buf)) {
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    return {
      format: "binary",
      byteLength,
      truncated: isPartialRead,
      value: {
        summary: isPartialRead
          ? `<binary ${byteLength} bytes, prefixSha256=${sha256.slice(0, 16)}>`
          : formatBinarySummary(buf),
        ...(isPartialRead ? { sha256Prefix: sha256, hashedBytes: buf.byteLength } : { sha256 }),
        sizeBytes: byteLength,
        previewHex: Buffer.from(buf.subarray(0, 32)).toString("hex"),
      },
    };
  }

  const truncated = byteLength > maxBytes;
  const sliceLen = Math.min(buf.byteLength, maxBytes);
  const textSlice = Buffer.from(buf.subarray(0, sliceLen)).toString("utf8");

  if (!truncated && !isPartialRead) {
    try {
      const parsed = JSON.parse(textSlice) as unknown;
      return {
        format: "json",
        byteLength,
        truncated: false,
        value: redact ? redactSecrets(parsed, options.keyName) : parsed,
      };
    } catch {
      // Plain text
    }
  }

  const safeText = redact ? redactSecrets(textSlice, options.keyName) : textSlice;
  return {
    format: "text",
    byteLength,
    truncated,
    value: typeof safeText === "string" && truncated ? `${safeText}... [truncated ${byteLength - sliceLen} bytes]` : safeText,
  };
}
