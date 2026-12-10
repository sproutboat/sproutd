// The realistic request bodies the survey sent, rebuilt here so the release benchmark sends the same bytes.
//
// These are the survey's own payloads (architecture-review-20261112/177), kept deterministic: the same item, the
// same 20 users, the same 30,000-row ingest document and the same 720x720 PNG. The harness writes them once into
// the payload directory and every stage reads them from disk; nothing is generated inside a measured app.
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function be32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  out.set(be32(data.length), 0);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(new TextEncoder().encode(type), 0);
  crcInput.set(data, 4);
  out.set(be32(crc32(crcInput)), 8 + data.length);
  return out;
}

/** A 720x720 RGB PNG, about 1 MB: a photo-like gradient with per-pixel grain so it does not compress to nothing. */
export function makePng(width = 720, height = 720): Uint8Array {
  const raw = new Uint8Array((width * 3 + 1) * height); // filter byte per row
  let seed = 0x9e3779b9;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 8) & 0xff;
  };
  let at = 0;
  for (let y = 0; y < height; y++) {
    raw[at++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const sky = Math.round((y / height) * 120) + 40;
      const glow = Math.round((1 - Math.hypot(x - width * 0.62, y - height * 0.32) / width) * 90);
      raw[at++] = Math.max(0, Math.min(255, sky + glow + (rand() % 12) - 6));
      raw[at++] = Math.max(0, Math.min(255, 90 + glow + (rand() % 12) - 6));
      raw[at++] = Math.max(0, Math.min(255, 150 - sky / 2 + (rand() % 12) - 6));
    }
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(be32(width), 0);
  ihdr.set(be32(height), 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 6 }))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

/** An 8 MB JSON document: 30,000 order rows, the shape an ingest endpoint parses. */
export function makeBigJson(records = 30_000): string {
  const categories = ["books", "garden", "kitchen", "toys", "outdoor", "office"];
  const rows: unknown[] = [];
  for (let i = 0; i < records; i++) {
    rows.push({
      id: i + 1,
      sku: `SKU-${String(i + 1).padStart(6, "0")}`,
      name: `Product number ${i + 1}`,
      category: categories[i % categories.length],
      price: Math.round((i % 977) * 1.37 * 100) / 100,
      quantity: (i * 7) % 113,
      tags: ["sale", categories[i % categories.length], i % 3 ? "online" : "store"],
      notes: "A description long enough that the document is about eight megabytes of JSON, as a real ingest payload would be.",
    });
  }
  return JSON.stringify({ batch: "2026-12-07", rows });
}

export function makeItem(i = 1): string {
  return JSON.stringify({ name: `item ${i}`, category: "office", price: 12.5 + i, quantity: 3 });
}

/** The streaming-json example's own shape: a users array whose members stream in. */
export function makeUsers(count = 20): string {
  const users = Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `user ${i + 1}`, email: `user${i + 1}@example.com` }));
  return JSON.stringify({ users });
}

/** The four survey body names, written as files the payload can point at. */
export const BODY_FILES = ["item", "users", "png", "bigjson"] as const;
export type BodyName = (typeof BODY_FILES)[number];

export function bodyBytes(name: BodyName): Uint8Array {
  if (name === "item") return new TextEncoder().encode(makeItem());
  if (name === "users") return new TextEncoder().encode(makeUsers());
  if (name === "bigjson") return new TextEncoder().encode(makeBigJson());
  return makePng();
}

/** The file name a request body is stored under (the request names the kind, not the file). */
export const bodyFile = (name: BodyName): string => `${name}.bin`;
