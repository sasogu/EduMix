// Capítulos internos de un audiolibro de un solo archivo: MP4/M4B (átomo `chpl`) y MP3 (tramas ID3 `CHAP`).
// Lectura por trozos con File.slice para no cargar un .m4b de cientos de MB en memoria.
import { decodeId3Text } from './id3.js';

const MAX_MOOV_BYTES = 32 * 1024 * 1024;
const MAX_ID3_BYTES = 16 * 1024 * 1024;

const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const synchsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

function normalize(list) {
  const out = list
    .filter(c => Number.isFinite(c.start) && c.start >= 0)
    .sort((a, b) => a.start - b.start)
    .map((c, i) => ({ start: Math.round(c.start * 1000) / 1000, title: (c.title || '').trim() || `Capítulo ${i + 1}` }));
  return out.length > 1 ? out : [];
}

// Busca un átomo hijo dentro de [start, end) y devuelve su rango de contenido
function findAtom(bytes, start, end, type) {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(bytes, o);
    const t = fourcc(bytes, o + 4);
    let header = 8;
    if (size === 1) { size = u64(bytes, o + 8); header = 16; }
    if (size === 0) size = end - o;
    if (size < header || o + size > end) return null;
    if (t === type) return { start: o + header, end: o + size };
    o += size;
  }
  return null;
}

// `moov` completo -> capítulos del átomo moov/udta/chpl (formato Nero)
export function parseChplFromMoov(bytes) {
  try {
    const udta = findAtom(bytes, 0, bytes.length, 'udta');
    const chpl = udta && findAtom(bytes, udta.start, udta.end, 'chpl');
    if (!chpl) return [];
    let o = chpl.start;
    const version = bytes[o];
    o += 4; // versión + flags
    if (version === 1) o += 4; // reservado
    const count = bytes[o]; // siempre 1 byte
    o += 1;
    const list = [];
    for (let i = 0; i < count && o + 9 <= chpl.end; i += 1) {
      const start = u64(bytes, o) / 1e7; // unidades de 100 ns
      const len = bytes[o + 8];
      const title = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(o + 9, o + 9 + len));
      list.push({ start, title });
      o += 9 + len;
    }
    return normalize(list);
  } catch {
    return [];
  }
}

// Etiqueta ID3v2 completa -> capítulos de las tramas CHAP (título en la subtrama TIT2)
export function parseId3Chapters(bytes) {
  try {
    if (bytes.length < 10 || fourcc(bytes, 0).slice(0, 3) !== 'ID3') return [];
    const ver = bytes[3];
    const end = Math.min(bytes.length, 10 + synchsafe(bytes, 6));
    let o = 10;
    if (bytes[5] & 0x40) o += 4 + (ver === 4 ? synchsafe(bytes, o) : u32(bytes, o));
    const list = [];
    while (o + 10 <= end) {
      const id = fourcc(bytes, o);
      const size = ver === 4 ? synchsafe(bytes, o + 4) : u32(bytes, o + 4);
      o += 10;
      if (!/^[A-Z0-9]{4}$/.test(id) || size <= 0 || o + size > end) break;
      if (id === 'CHAP') {
        let p = o;
        while (p < o + size && bytes[p] !== 0) p += 1; // id del elemento
        p += 1;
        const startMs = u32(bytes, p);
        p += 16; // inicio, fin, desplazamientos
        let title = '';
        while (p + 10 <= o + size) {
          const sid = fourcc(bytes, p);
          const ssize = ver === 4 ? synchsafe(bytes, p + 4) : u32(bytes, p + 4);
          p += 10;
          if (ssize <= 0 || p + ssize > o + size) break;
          if (sid === 'TIT2') title = decodeId3Text(bytes, p, ssize);
          p += ssize;
        }
        list.push({ start: startMs / 1000, title });
      }
      o += size;
    }
    return normalize(list);
  } catch {
    return [];
  }
}

async function readSlice(file, from, to) {
  return new Uint8Array(await file.slice(from, to).arrayBuffer());
}

// Recorre los átomos de primer nivel leyendo solo sus cabeceras hasta dar con `moov`
async function readMoov(file) {
  let o = 0;
  while (o + 8 <= file.size) {
    const head = await readSlice(file, o, o + 16);
    let size = u32(head, 0);
    const t = fourcc(head, 4);
    let header = 8;
    if (size === 1) { size = u64(head, 8); header = 16; }
    if (size === 0) size = file.size - o;
    if (size < header) return null;
    if (t === 'moov') {
      if (size - header > MAX_MOOV_BYTES) return null;
      return readSlice(file, o + header, o + size);
    }
    o += size;
  }
  return null;
}

export async function extractChaptersFromFile(file) {
  try {
    if (!file || !file.size) return [];
    const head = await readSlice(file, 0, 10);
    if (fourcc(head, 0).slice(0, 3) === 'ID3') {
      const total = 10 + synchsafe(head, 6);
      if (total > MAX_ID3_BYTES) return [];
      return parseId3Chapters(await readSlice(file, 0, total));
    }
    const moov = await readMoov(file);
    return moov ? parseChplFromMoov(moov) : [];
  } catch {
    return [];
  }
}

// Índice del capítulo que contiene `position` (segundos); -1 si no hay capítulos
export function chapterIndexAt(chapters, position) {
  if (!Array.isArray(chapters) || !chapters.length) return -1;
  let idx = 0;
  for (let i = 0; i < chapters.length; i += 1) {
    if (chapters[i].start <= position + 0.25) idx = i; else break;
  }
  return idx;
}

// Destino al pasar al capítulo siguiente/anterior; null si no hay (al retroceder, tras 3 s vuelve al inicio del actual)
export function chapterStepTarget(chapters, position, direction) {
  const idx = chapterIndexAt(chapters, position);
  if (idx === -1) return null;
  if (direction > 0) return idx + 1 < chapters.length ? chapters[idx + 1].start : null;
  if (position - chapters[idx].start > 3) return chapters[idx].start;
  return idx > 0 ? chapters[idx - 1].start : 0;
}
