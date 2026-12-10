// An OG-image endpoint, satori-shaped: wrap the title into lines against a width,
// measure every word, lay out a 1200x630 card (eyebrow, title, author row, a
// column of stats) and serialise it as SVG. satori's rasteriser is wasm
// (@resvg/resvg-wasm); sproutd runs no WebAssembly, so this endpoint stops at the
// layout and returns the SVG, which is where satori's memory goes anyway.
const W = 1200;
const H = 630;
const PAD = 72;

function escapeXml(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "&") out += "&amp;";
    else if (c === "<") out += "&lt;";
    else if (c === ">") out += "&gt;";
    else if (c === '"') out += "&quot;";
    else if (c === "'") out += "&apos;";
    else out += c;
  }
  return out;
}

// A sans-serif advance-width table, enough to wrap like satori does.
const NARROW = "iljtfrI.,:;'|!()[]";
const WIDE = "mMW@%";
function measure(text, size, weight) {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === " ") units += 0.27;
    else if (NARROW.indexOf(c) >= 0) units += 0.32;
    else if (WIDE.indexOf(c) >= 0) units += 0.92;
    else if (c >= "A" && c <= "Z") units += 0.66;
    else units += 0.55;
  }
  return units * size * (weight === 700 ? 1.045 : 1);
}

function wrap(text, size, weight, maxWidth) {
  const words = text.split(" ").filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? line + " " + word : word;
    if (measure(next, size, weight) > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function render(title, author, tag) {
  const titleSize = 64;
  const titleLines = wrap(title, titleSize, 700, W - PAD * 2).slice(0, 3);
  const titleHeight = titleLines.length * (titleSize + 12);
  const authorWidth = measure(author, 30, 500);
  const tagWidth = measure(tag, 24, 700);
  const stats = [
    { label: "cold start", value: "38 ms" },
    { label: "p99", value: "61 ms" },
    { label: "memory", value: "22 MiB" },
  ];

  let svg = "";
  svg += `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">`;
  svg += `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b1a2b"/><stop offset="1" stop-color="#123c4a"/></linearGradient></defs>`;
  svg += `<rect width="${W}" height="${H}" fill="url(#bg)"/>`;
  for (let i = 0; i < 24; i++) {
    const x = (i * 137) % W;
    const y = (i * 89) % H;
    const r = 6 + (i % 7) * 3;
    svg += `<circle cx="${x}" cy="${y}" r="${r}" fill="#2fd6a5" opacity="${0.04 + (i % 5) * 0.01}"/>`;
  }
  svg += `<rect x="${PAD}" y="${PAD}" width="${tagWidth + 36}" height="44" rx="22" fill="#2fd6a5" opacity="0.16"/>`;
  svg += `<text x="${PAD + 18}" y="${PAD + 30}" font-family="Inter, sans-serif" font-size="24" font-weight="700" fill="#2fd6a5">${escapeXml(tag.toUpperCase())}</text>`;
  let y = PAD + 120;
  for (const line of titleLines) {
    svg += `<text x="${PAD}" y="${y}" font-family="Inter, sans-serif" font-size="${titleSize}" font-weight="700" fill="#f4f7f9">${escapeXml(line)}</text>`;
    y += titleSize + 12;
  }
  const avatarY = Math.max(y + 40, H - PAD - 300);
  svg += `<circle cx="${PAD + 28}" cy="${avatarY + 28}" r="28" fill="#2fd6a5"/>`;
  svg += `<text x="${PAD + 72}" y="${avatarY + 38}" font-family="Inter, sans-serif" font-size="30" font-weight="500" fill="#cfe0e6">${escapeXml(author)}</text>`;
  const statsTop = H - PAD - 150;
  stats.forEach((stat, i) => {
    const x = PAD + i * 260;
    svg += `<rect x="${x}" y="${statsTop}" width="220" height="120" rx="16" fill="#ffffff" opacity="0.06"/>`;
    svg += `<text x="${x + 24}" y="${statsTop + 40}" font-family="Inter, sans-serif" font-size="22" font-weight="500" fill="#8fb3bf">${escapeXml(stat.label)}</text>`;
    svg += `<text x="${x + 24}" y="${statsTop + 88}" font-family="Inter, sans-serif" font-size="40" font-weight="700" fill="#f4f7f9">${escapeXml(stat.value)}</text>`;
  });
  svg += `</svg>`;
  return { svg, titleLines, titleHeight };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/og") return new Response("not found", { status: 404 });
    const title = url.searchParams.get("title") || "A default title for the card";
    const author = url.searchParams.get("author") || "The Sproutboat team";
    const tag = url.searchParams.get("tag") || "Engineering";
    const card = render(title, author, tag);
    return new Response(card.svg, {
      headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=300", "x-title-lines": String(card.titleLines.length) },
    });
  },
};
