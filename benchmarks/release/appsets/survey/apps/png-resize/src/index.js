// A realistic image pipeline on a Worker: decode an uploaded PNG, resize it with
// bilinear sampling, re-encode it as PNG. All JS: sproutd has no WebAssembly (so no
// image library) and its CompressionStream/DecompressionStream never resolve (a
// two-line diag app hangs on both), so the zlib work is a pure-JS inflate and a
// stored-block deflate.
const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

let CRC_TABLE = null;

function crc32(bytes) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function be32(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  out.set(be32(data.length), 0);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) crc[i] = type.charCodeAt(i);
  crc.set(data, 4);
  out.set(be32(crc32(crc)), 8 + data.length);
  return out;
}

function reverseBits(code, length) {
  let out = 0;
  for (let i = 0; i < length; i++) {
    out = (out << 1) | (code & 1);
    code >>>= 1;
  }
  return out;
}

/** A canonical Huffman decoding table: index by the next `max` stream bits, entry = (length << 16) | symbol. */
function buildTable(lengths) {
  let max = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > max) max = lengths[i];
  if (max === 0) return { max: 1, table: [-1, -1] };
  const size = 1 << max;
  const table = new Array(size).fill(-1);
  const count = new Array(max + 1).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) count[lengths[i]]++;
  const next = new Array(max + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= max; bits++) {
    code = (code + count[bits - 1]) << 1;
    next[bits] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (!length) continue;
    const reversed = reverseBits(next[length]++, length);
    const entry = (length << 16) | symbol;
    for (let i = reversed; i < size; i += 1 << length) table[i] = entry;
  }
  return { max, table };
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** zlib (RFC 1950) wrapping deflate (RFC 1951): stored, fixed and dynamic blocks. */
function inflateZlib(data, stats) {
  const CAP = 16 << 20;
  let pos = 2; // skip the zlib header (deflate, 32K window; no dictionary)
  let bitBuffer = 0;
  let bitCount = 0;
  let out = new Uint8Array(Math.max(1 << 16, data.length * 3));
  let outLength = 0;

  function ensure(extra) {
    if (outLength + extra > CAP) throw new Error(`inflate output over ${CAP} bytes`);
    if (outLength + extra <= out.length) return;
    let capacity = out.length * 2;
    while (capacity < outLength + extra) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(out.subarray(0, outLength));
    out = grown;
  }
  function peek(count) {
    while (bitCount < count) {
      if (pos < data.length) bitBuffer |= data[pos] << bitCount;
      pos++;
      bitCount += 8;
    }
    return bitBuffer & ((1 << count) - 1);
  }
  function skip(count) {
    bitBuffer >>>= count;
    bitCount -= count;
  }
  function bits(count) {
    const value = peek(count);
    skip(count);
    return value;
  }
  function decode(table) {
    const entry = table.table[peek(table.max)];
    if (entry < 0) throw new Error("bad huffman code");
    skip(entry >>> 16);
    return entry & 0xffff;
  }

  let fixedLiteral = null;
  let fixedDistance = null;
  function fixed() {
    if (fixedLiteral) return;
    const literal = new Array(288);
    for (let i = 0; i < 144; i++) literal[i] = 8;
    for (let i = 144; i < 256; i++) literal[i] = 9;
    for (let i = 256; i < 280; i++) literal[i] = 7;
    for (let i = 280; i < 288; i++) literal[i] = 8;
    fixedLiteral = buildTable(literal);
    const distance = new Array(32).fill(5);
    fixedDistance = buildTable(distance);
  }

  for (;;) {
    if (stats) stats.blocks++;
    const final = bits(1);
    const type = bits(2);
    if (type === 0) {
      // stored: drop to the next byte boundary, then LEN / NLEN
      skip(bitCount % 8);
      const length = bits(16);
      bits(16); // NLEN, unchecked like zlib's fast path
      ensure(length);
      for (let i = 0; i < length; i++) out[outLength++] = bits(8);
    } else {
      let literalTable;
      let distanceTable;
      if (type === 1) {
        fixed();
        literalTable = fixedLiteral;
        distanceTable = fixedDistance;
      } else if (type === 2) {
        const hlit = bits(5) + 257;
        const hdist = bits(5) + 1;
        const hclen = bits(4) + 4;
        const codeLengths = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLengths[CODE_ORDER[i]] = bits(3);
        const codeTable = buildTable(codeLengths);
        if (stats && codeTable.max > stats.maxLen) stats.maxLen = codeTable.max;
        const lengths = new Array(hlit + hdist).fill(0);
        let at = 0;
        while (at < hlit + hdist) {
          const symbol = decode(codeTable);
          if (symbol < 16) lengths[at++] = symbol;
          else if (symbol === 16) {
            const previous = lengths[at - 1];
            const repeat = bits(2) + 3;
            for (let i = 0; i < repeat; i++) lengths[at++] = previous;
          } else if (symbol === 17) {
            const repeat = bits(3) + 3;
            for (let i = 0; i < repeat; i++) lengths[at++] = 0;
          } else {
            const repeat = bits(7) + 11;
            for (let i = 0; i < repeat; i++) lengths[at++] = 0;
          }
        }
        literalTable = buildTable(lengths.slice(0, hlit));
        if (stats && literalTable.max > stats.maxLen) stats.maxLen = literalTable.max;
        if (stats) stats.hlit = hlit;
        distanceTable = buildTable(lengths.slice(hlit));
      } else {
        throw new Error("reserved block type");
      }
      for (;;) {
        const symbol = decode(literalTable);
        if (symbol < 256) {
          ensure(1);
          out[outLength++] = symbol;
        } else if (symbol === 256) {
          break;
        } else {
          const index = symbol - 257;
          if (index >= LENGTH_BASE.length) throw new Error("bad length symbol");
          const length = LENGTH_BASE[index] + bits(LENGTH_EXTRA[index]);
          const distanceSymbol = decode(distanceTable);
          const distance = DIST_BASE[distanceSymbol] + bits(DIST_EXTRA[distanceSymbol]);
          ensure(length);
          for (let i = 0; i < length; i++) {
            out[outLength] = out[outLength - distance];
            outLength++;
          }
        }
      }
    }
    if (final) break;
  }
  if (stats) stats.outLen = outLength;
  return out.subarray(0, outLength);
}

/** A valid zlib stream with stored (uncompressed) deflate blocks: no compression, no compressor. */
function deflateStored(bytes) {
  const MAX = 65535;
  const blocks = Math.max(1, Math.ceil(bytes.length / MAX));
  const out = new Uint8Array(2 + blocks * 5 + bytes.length + 4);
  let at = 0;
  out[at++] = 0x78;
  out[at++] = 0x01;
  for (let start = 0; start < bytes.length || (bytes.length === 0 && start === 0); start += MAX) {
    const length = Math.min(MAX, bytes.length - start);
    out[at++] = start + length >= bytes.length ? 1 : 0;
    out[at++] = length & 255;
    out[at++] = (length >>> 8) & 255;
    out[at++] = ~length & 255;
    out[at++] = (~length >>> 8) & 255;
    out.set(bytes.subarray(start, start + length), at);
    at += length;
    if (bytes.length === 0) break;
  }
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  out[at++] = (b >>> 8) & 255;
  out[at++] = b & 255;
  out[at++] = (a >>> 8) & 255;
  out[at++] = a & 255;
  return out.subarray(0, at);
}

function read32(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

/** Decode a non-interlaced 8-bit PNG (grey, RGB, grey+alpha or RGBA) into RGBA. */
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error("not a PNG");
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  let idatBytes = 0;
  let at = 8;
  while (at < bytes.length) {
    const length = read32(bytes, at);
    let type = "";
    for (let i = 0; i < 4; i++) type += String.fromCharCode(bytes[at + 4 + i]);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = read32(data, 0);
      height = read32(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error("interlaced PNG");
    } else if (type === "IDAT") {
      idat.push(data);
      idatBytes += data.length;
    } else if (type === "IEND") {
      break;
    }
    at += 12 + length;
  }
  if (bitDepth !== 8) throw new Error("unsupported bit depth");
  const bpp = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!bpp) throw new Error("unsupported colour type");

  const packed = new Uint8Array(idatBytes);
  let off = 0;
  for (let i = 0; i < idat.length; i++) {
    packed.set(idat[i], off);
    off += idat[i].length;
  }
  const raw = inflateZlib(packed);
  const stride = width * bpp;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x];
      const left = x >= bpp ? pixels[dst + x - bpp] : 0;
      const above = y > 0 ? pixels[up + x] : 0;
      const corner = y > 0 && x >= bpp ? pixels[up + x - bpp] : 0;
      let result = value;
      if (filter === 1) result = value + left;
      else if (filter === 2) result = value + above;
      else if (filter === 3) result = value + ((left + above) >> 1);
      else if (filter === 4) {
        const p = left + above - corner;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - above);
        const pc = Math.abs(p - corner);
        result = value + (pa <= pb && pa <= pc ? left : pb <= pc ? above : corner);
      }
      pixels[dst + x] = result & 255;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += bpp) {
    if (bpp === 1) {
      rgba[i * 4] = pixels[p];
      rgba[i * 4 + 1] = pixels[p];
      rgba[i * 4 + 2] = pixels[p];
      rgba[i * 4 + 3] = 255;
    } else if (bpp === 2) {
      rgba[i * 4] = pixels[p];
      rgba[i * 4 + 1] = pixels[p];
      rgba[i * 4 + 2] = pixels[p];
      rgba[i * 4 + 3] = pixels[p + 1];
    } else if (bpp === 3) {
      rgba[i * 4] = pixels[p];
      rgba[i * 4 + 1] = pixels[p + 1];
      rgba[i * 4 + 2] = pixels[p + 2];
      rgba[i * 4 + 3] = 255;
    } else {
      rgba[i * 4] = pixels[p];
      rgba[i * 4 + 1] = pixels[p + 1];
      rgba[i * 4 + 2] = pixels[p + 2];
      rgba[i * 4 + 3] = pixels[p + 3];
    }
  }
  return { width, height, data: rgba };
}

/** Bilinear resize of an RGBA image. */
function resize(image, targetWidth) {
  const sw = image.width;
  const sh = image.height;
  const dw = Math.max(1, Math.min(targetWidth, sw));
  const dh = Math.max(1, Math.round((sh * dw) / sw));
  const src = image.data;
  const out = new Uint8Array(dw * dh * 4);
  const xRatio = sw / dw;
  const yRatio = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, y * yRatio);
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, x * xRatio);
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sx - x0;
      const a = (y0 * sw + x0) * 4;
      const b = (y0 * sw + x1) * 4;
      const c = (y1 * sw + x0) * 4;
      const d = (y1 * sw + x1) * 4;
      const o = (y * dw + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const top = src[a + channel] * (1 - wx) + src[b + channel] * wx;
        const bottom = src[c + channel] * (1 - wx) + src[d + channel] * wx;
        out[o + channel] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return { width: dw, height: dh, data: out };
}

function encodePng(data, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateStored(raw);
  const ihdr = new Uint8Array(13);
  ihdr.set(be32(width), 0);
  ihdr.set(be32(height), 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunks = [new Uint8Array(SIG), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  let total = 0;
  for (const c of chunks) total += c.length;
  const png = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    png.set(c, at);
    at += c.length;
  }
  return png;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/stats") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      const idat = [];
      let idatBytes = 0;
      let at = 8;
      while (at < bytes.length) {
        const length = read32(bytes, at);
        let type = "";
        for (let i = 0; i < 4; i++) type += String.fromCharCode(bytes[at + 4 + i]);
        if (type === "IDAT") {
          idat.push(bytes.subarray(at + 8, at + 8 + length));
          idatBytes += length;
        }
        at += 12 + length;
      }
      const packed = new Uint8Array(idatBytes);
      let off = 0;
      for (let i = 0; i < idat.length; i++) {
        packed.set(idat[i], off);
        off += idat[i].length;
      }
      const stats = { blocks: 0, maxLen: 0, hlit: 0, outLen: 0, idatBytes };
      try {
        inflateZlib(packed, stats);
        return Response.json({ ok: true, stats });
      } catch (error) {
        return Response.json({ ok: false, error: String(error), stats });
      }
    }
    if (url.pathname !== "/resize") return new Response(`not found: ${url.pathname}`, { status: 404 });
    const width = Number(url.searchParams.get("w") || 384);
    const input = new Uint8Array(await request.arrayBuffer());
    const image = decodePng(input);
    const resized = resize(image, width);
    const png = encodePng(resized.data, resized.width, resized.height);
    return new Response(png, {
      headers: { "content-type": "image/png", "x-source-size": `${image.width}x${image.height}` },
    });
  },
};
