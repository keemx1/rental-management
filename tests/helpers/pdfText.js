/**
 * Minimal, dependency-free PDF text reader for the PDFs this system produces
 * (Skia/PDF from headless Chromium). It is intentionally narrow: it resolves
 * page font resources -> ToUnicode CMaps -> hex/literal text operators so a
 * regression test can compare the FINAL PDF text against the entered notice,
 * including the last line on the last page.
 */
'use strict';

const fs = require('fs');
const zlib = require('zlib');

function parseObjects(buf) {
  const raw = buf.toString('latin1');
  const objects = new Map();
  const re = /(\d+)\s+0\s+obj\s*([\s\S]*?)\s*endobj/g;
  let m;
  while ((m = re.exec(raw))) objects.set(Number(m[1]), m[2]);
  return { raw, objects };
}

function inflateStream(body) {
  if (!/\/\s*Filter\s*\/FlateDecode/.test(body)) return null;
  const sm = body.match(/stream\r?\n/);
  if (!sm) return null;
  const lenMatch = body.slice(0, sm.index).match(/\/Length\s+(\d+)/);
  if (!lenMatch) return null;
  const start = sm.index + sm[0].length;
  const compressed = Buffer.from(body.slice(start, start + Number(lenMatch[1])), 'latin1');
  try {
    return zlib.inflateSync(compressed).toString('latin1');
  } catch (_) {
    return null;
  }
}

function unicodeFromHex(hex) {
  let out = '';
  for (let i = 0; i + 3 < hex.length; i += 4) {
    const cp = parseInt(hex.slice(i, i + 4), 16);
    if (Number.isFinite(cp)) out += String.fromCodePoint(cp);
  }
  return out;
}

function parseCMap(text) {
  const map = new Map();
  if (!text) return map;
  for (const block of text.matchAll(/\d+\s+beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(parseInt(pair[1], 16), unicodeFromHex(pair[2]));
    }
  }
  for (const block of text.matchAll(/\d+\s+beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const row of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g)) {
      const lo = parseInt(row[1], 16);
      const hi = parseInt(row[2], 16);
      if (row[3]) {
        const base = parseInt(row[3], 16);
        for (let code = lo; code <= hi && code - lo < 512; code++) {
          map.set(code, String.fromCodePoint(base + (code - lo)));
        }
      } else if (row[4]) {
        const items = [...row[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => unicodeFromHex(x[1]));
        items.forEach((value, i) => map.set(lo + i, value));
      }
    }
  }
  return map;
}

function fontMapsForPage(objects, pageBody) {
  const fontBlock = (pageBody.match(/\/Font\s*<<([\s\S]*?)>>/) || [])[1] || '';
  const maps = new Map();
  for (const ref of fontBlock.matchAll(/\/([A-Za-z0-9]+)\s+(\d+)\s+0\s+R/g)) {
    const name = ref[1];
    const fontBody = objects.get(Number(ref[2])) || '';
    const toUnicode = (fontBody.match(/\/ToUnicode\s+(\d+)\s+0\s+R/) || [])[1];
    const cmap = toUnicode ? parseCMap(inflateStream(objects.get(Number(toUnicode)) || '')) : null;
    maps.set(name, cmap || new Map());
  }
  return maps;
}

function decodeTextString(token, hex, fontMap) {
  let bytes;
  if (hex != null) {
    const clean = String(hex).replace(/\s+/g, '');
    bytes = [];
    for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  } else {
    bytes = [];
    for (const ch of String(token || '')) bytes.push(ch.charCodeAt(0) & 0xff);
  }
  if (!fontMap || !fontMap.size) return bytes.map((b) => String.fromCharCode(b)).join('');

  // Skia Type3 subset fonts use one-byte codes; Identity-H fonts use two.
  const hasWideCodes = [...fontMap.keys()].some((k) => k > 255);
  if (hasWideCodes) {
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      out += fontMap.get(code) || String.fromCharCode(bytes[i + 1]);
    }
    return out;
  }
  return bytes.map((b) => fontMap.get(b) || String.fromCharCode(b)).join('');
}

function extractPageText(content, fontMaps) {
  const tokens = [];
  const re = /\/([A-Za-z0-9#]+)|<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\()])*)\)|([A-Za-z*'"]+)/g;
  let m;
  while ((m = re.exec(content))) {
    tokens.push({ name: m[1], hex: m[2], literal: m[3], op: m[4] });
  }
  let currentFont = null;
  let lastName = null;
  let out = '';
  for (const t of tokens) {
    if (t.name) { lastName = t.name; continue; }
    if (t.op === 'Tf') { currentFont = lastName; continue; }
    if (t.hex !== undefined || t.literal !== undefined) {
      out += decodeTextString(t.literal, t.hex, fontMaps.get(currentFont));
      continue;
    }
    if (t.op && /^(Tj|TJ|'|\")$/.test(t.op)) continue;
  }
  // Skia subset fonts can map a glyph to U+0000; that byte is never real
  // document text and would otherwise break contiguous phrase matching.
  return out.replace(/\u0000/g, '');
}

function extractPdfText(filePath) {
  const buf = fs.readFileSync(filePath);
  const { raw, objects } = parseObjects(buf);
  const pagesTree = [...raw.matchAll(/\/Type\s*\/Pages\b[\s\S]*?\/Kids\s*\[([\s\S]*?)\]/g)].pop();
  const kids = pagesTree
    ? [...pagesTree[1].matchAll(/(\d+)\s+0\s+R/g)].map((m) => Number(m[1]))
    : [...objects.keys()].filter((id) => /\/Type\s*\/Page\b/.test(objects.get(id))).sort((a, b) => a - b);
  const pageTexts = [];

  for (const id of kids) {
    const pageBody = objects.get(id) || '';
    if (!/\/Type\s*\/Page\b/.test(pageBody)) continue;
    const fontMaps = fontMapsForPage(objects, pageBody);
    const contents = (pageBody.match(/\/Contents\s+(\d+)\s+0\s+R/) || [])[1];
    let content = '';
    if (contents) content = inflateStream(objects.get(Number(contents)) || '') || '';
    pageTexts.push(extractPageText(content, fontMaps));
  }
  return {
    pages: pageTexts.length,
    pageTexts,
    text: pageTexts.join('\n'),
  };
}

module.exports = { extractPdfText };
