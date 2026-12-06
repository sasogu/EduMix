// Lectura de etiquetas ID3v2 (carátula APIC y textos TIT2/TPE1/TALB) desde un ArrayBuffer.

export function readSynchsafeInt(bytes, offset) {
  return (
    (bytes[offset] & 0x7f) << 21 |
    (bytes[offset + 1] & 0x7f) << 14 |
    (bytes[offset + 2] & 0x7f) << 7 |
    (bytes[offset + 3] & 0x7f)
  );
}

export function readUInt32BE(bytes, offset) {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | (bytes[offset + 3]);
}

export function readUntilNull(bytes, offset, encodingByte) {
  // encoding 0/3: ISO-8859-1/UTF-8 null-terminated with 0x00
  // encoding 1/2: UTF-16 with BOM/BE, null as 0x00 0x00 (we skip properly by searching for double zero)
  if (encodingByte === 1 || encodingByte === 2) {
    for (let i = offset; i + 1 < bytes.length; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) {
        return { end: i + 2 };
      }
    }
    return { end: bytes.length };
  }
  for (let i = offset; i < bytes.length; i += 1) {
    if (bytes[i] === 0) return { end: i + 1 };
  }
  return { end: bytes.length };
}

export function extractCoverArtFromArrayBuffer(arrayBuffer) {
  try {
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 10) return null;
    // ID3v2 at start
    if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
      // Try ID3v2.2 'PIC' or skip
      return null;
    }
    const ver = bytes[3]; // 3 for v2.3, 4 for v2.4
    const flags = bytes[5];
    const tagSize = readSynchsafeInt(bytes, 6) + 10;
    let offset = 10;
    if (flags & 0x40) {
      // Extended header present
      if (ver === 4) {
        const extSize = readSynchsafeInt(bytes, offset);
        offset += 4 + extSize;
      } else {
        const extSize = readUInt32BE(bytes, offset);
        offset += 4 + extSize;
      }
    }
    while (offset + 10 <= bytes.length && offset < tagSize) {
      const frameId = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
      let frameSize = ver === 4 ? readSynchsafeInt(bytes, offset + 4) : readUInt32BE(bytes, offset + 4);
      const frameFlags = (bytes[offset + 8] << 8) | bytes[offset + 9];
      offset += 10;
      if (!frameId.trim() || frameSize <= 0) break;
      if (offset + frameSize > bytes.length) break;
      if (frameId === 'APIC') {
        const enc = bytes[offset];
        let i = offset + 1;
        // MIME type null-terminated
        const mimeEnd = readUntilNull(bytes, i, 0).end; // MIME is ISO-8859-1
        const mime = new TextDecoder('iso-8859-1', { fatal: false }).decode(bytes.slice(i, mimeEnd - 1)) || 'image/jpeg';
        i = mimeEnd;
        // Picture type
        const picType = bytes[i];
        i += 1;
        // Description (encoding dependent)
        const descEnd = readUntilNull(bytes, i, enc).end;
        i = descEnd;
        // The rest is image data
        const imgBytes = bytes.slice(i, offset + frameSize);
        const blob = new Blob([imgBytes], { type: mime || 'image/jpeg' });
        return { mimeType: blob.type, blob };
      }
      offset += frameSize;
    }
  } catch (e) {
    // ignore parsing errors
  }
  return null;
}

// ========== ID3 text (TIT2/TPE1/TALB) ==========
export function decodeId3Text(bytes, offset, size) {
  if (size <= 1) return '';
  const enc = bytes[offset];
  const body = bytes.slice(offset + 1, offset + size);
  let label = 'iso-8859-1';
  if (enc === 1) label = 'utf-16';
  else if (enc === 2) label = 'utf-16be';
  else if (enc === 3) label = 'utf-8';
  let text = '';
  try { text = new TextDecoder(label, { fatal: false }).decode(body); } catch {}
  return (text || '').replace(/\u0000+/g, '').trim();
}

export function extractId3TextFrames(arrayBuffer) {
  try {
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 10) return null;
    if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;
    const ver = bytes[3];
    const flags = bytes[5];
    const tagSize = readSynchsafeInt(bytes, 6) + 10;
    let offset = 10;
    if (flags & 0x40) {
      if (ver === 4) {
        const extSize = readSynchsafeInt(bytes, offset);
        offset += 4 + extSize;
      } else {
        const extSize = readUInt32BE(bytes, offset);
        offset += 4 + extSize;
      }
    }
    const out = { title: '', artist: '', album: '' };
    while (offset + 10 <= bytes.length && offset < tagSize) {
      const frameId = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
      let frameSize = ver === 4 ? readSynchsafeInt(bytes, offset + 4) : readUInt32BE(bytes, offset + 4);
      offset += 10;
      if (!frameId.trim() || frameSize <= 0) break;
      if (offset + frameSize > bytes.length) break;
      if (frameId === 'TIT2' || frameId === 'TPE1' || frameId === 'TALB') {
        const val = decodeId3Text(bytes, offset, frameSize);
        if (frameId === 'TIT2' && val) out.title = val;
        if (frameId === 'TPE1' && val) out.artist = val;
        if (frameId === 'TALB' && val) out.album = val;
      }
      offset += frameSize;
    }
    return out;
  } catch {
    return null;
  }
}
