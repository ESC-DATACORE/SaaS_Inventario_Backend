// backend/src/services/whatsappMediaNormalize.js
//
// Deja un archivo en un formato que la Cloud API de WhatsApp acepta antes de
// subirlo a Meta (documentación de Meta, "Supported media types"):
//   - imagen: solo JPEG o PNG, máximo 5 MB. WebP/GIF/HEIC o fotos grandes se
//     pasan a JPEG con sharp (y se reducen si hace falta).
//   - audio: AAC, AMR, MP3, MP4 (M4A) u OGG con Opus, máximo 16 MB. El
//     navegador graba en WebM con Opus: el mismo Opus se pasa a un contenedor
//     OGG sin recodificar (remuxWebmOpusToOgg).
//   - video: MP4 o 3GP, máximo 16 MB. No hay conversión de video: se avisa.
// Sin esto Meta rechazaba las imágenes y los audios enviados desde Pitbox.

const IMAGE_MAX = 5 * 1024 * 1024;
const AV_MAX = 16 * 1024 * 1024;
const AUDIO_OK = ['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/ogg'];
const VIDEO_OK = ['video/mp4', 'video/3gpp'];

function userError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

const baseMime = (m) => String(m || '').split(';')[0].trim().toLowerCase();
const withExt = (name, ext) => `${String(name || 'archivo').replace(/\.[^./\\]+$/, '')}.${ext}`;

/* ─────────────── WebM (Matroska) con Opus → Ogg Opus ─────────────── */

const MASTER = new Set([
  0x18538067, // Segment
  0x1654ae6b, // Tracks
  0xae, // TrackEntry
  0x1f43b675, // Cluster
  0xa0, // BlockGroup
]);
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK = 0xa1;

function readVint(buf, pos, keepMarker) {
  const first = buf[pos];
  if (first === undefined) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) { len += 1; mask >>= 1; }
  if (len > 8 || pos + len > buf.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

/** Paquetes Opus y OpusHead (CodecPrivate) de un WebM grabado por el navegador. */
function parseWebmOpus(buf) {
  let pos = 0;
  let codec = null;
  let opusHead = null;
  const packets = [];
  while (pos < buf.length) {
    const id = readVint(buf, pos, true);
    if (!id) break;
    const size = readVint(buf, pos + id.len, false);
    if (!size) break;
    const start = pos + id.len + size.len;
    if (MASTER.has(id.value)) { pos = start; continue; } // se entra al contenido
    if (size.unknown) break;
    const end = Math.min(start + size.value, buf.length);
    if (id.value === ID_CODEC_ID) codec = buf.slice(start, end).toString('latin1');
    else if (id.value === ID_CODEC_PRIVATE) opusHead = Buffer.from(buf.slice(start, end));
    else if (id.value === ID_SIMPLE_BLOCK || id.value === ID_BLOCK) {
      const track = readVint(buf, start, false);
      if (track) {
        const flags = buf[start + track.len + 2];
        const lacing = (flags >> 1) & 0x03;
        const dataStart = start + track.len + 3;
        if (lacing !== 0) throw userError('El audio grabado usa un formato que Pitbox no puede convertir para WhatsApp.');
        if (dataStart < end) packets.push(Buffer.from(buf.slice(dataStart, end)));
      }
    }
    pos = end;
  }
  if (codec && codec !== 'A_OPUS') throw userError(`El audio grabado está en ${codec}; WhatsApp solo acepta Opus, MP3, M4A, AAC o AMR.`);
  if (!packets.length) throw userError('El audio grabado está vacío o dañado.');
  return { opusHead, packets };
}

/** Muestras (a 48 kHz) de un paquete Opus según su TOC (RFC 6716 §3.1). */
function opusPacketSamples(packet) {
  const toc = packet[0];
  const config = toc >> 3;
  let frameMs;
  if (config < 12) frameMs = [10, 20, 40, 60][config % 4];
  else if (config < 16) frameMs = [10, 20][config % 2];
  else frameMs = [2.5, 5, 10, 20][config % 4];
  const code = toc & 0x03;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] & 0x3f) : 2;
  return Math.round(frames * frameMs * 48);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();

function oggCrc(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

function oggPage({ packet, granule, serial, seq, headerType }) {
  const lacing = [];
  let left = packet.length;
  while (left >= 255) { lacing.push(255); left -= 255; }
  lacing.push(left);
  if (lacing.length > 255) throw userError('El audio tiene un fragmento demasiado grande para WhatsApp.');
  const header = Buffer.alloc(27 + lacing.length);
  header.write('OggS', 0, 'latin1');
  header[4] = 0;
  header[5] = headerType;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(seq, 18);
  header.writeUInt32LE(0, 22);
  header[26] = lacing.length;
  lacing.forEach((v, i) => { header[27 + i] = v; });
  const page = Buffer.concat([header, packet]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

function defaultOpusHead() {
  const h = Buffer.alloc(19);
  h.write('OpusHead', 0, 'latin1');
  h[8] = 1; // versión
  h[9] = 1; // canales
  h.writeUInt16LE(312, 10); // pre-skip
  h.writeUInt32LE(48000, 12);
  h.writeInt16LE(0, 16);
  h[18] = 0;
  return h;
}

/** WebM/Opus → Ogg/Opus: los mismos paquetes, otro contenedor (RFC 7845). */
function remuxWebmOpusToOgg(webm) {
  const { opusHead, packets } = parseWebmOpus(webm);
  const head = opusHead && opusHead.slice(0, 8).toString('latin1') === 'OpusHead' ? opusHead : defaultOpusHead();
  const vendor = Buffer.from('Pitbox', 'latin1');
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'latin1');
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12);
  tags.writeUInt32LE(0, 12 + vendor.length);

  const serial = (Math.random() * 0xffffffff) >>> 0;
  const pages = [
    oggPage({ packet: head, granule: 0, serial, seq: 0, headerType: 0x02 }),
    oggPage({ packet: tags, granule: 0, serial, seq: 1, headerType: 0x00 }),
  ];
  let granule = 0;
  packets.forEach((p, i) => {
    granule += opusPacketSamples(p);
    pages.push(oggPage({ packet: p, granule, serial, seq: i + 2, headerType: i === packets.length - 1 ? 0x04 : 0x00 }));
  });
  return Buffer.concat(pages);
}

/* ─────────────── Imagen → JPEG ─────────────── */

async function toWhatsAppImage(buffer, mime, filename) {
  if ((mime === 'image/jpeg' || mime === 'image/png') && buffer.length <= IMAGE_MAX) return null;
  const sharp = require('sharp');
  let out;
  try {
    for (const [width, quality] of [[2560, 85], [1920, 80], [1600, 72], [1280, 65]]) {
      out = await sharp(buffer, { failOn: 'none' }).rotate()
        .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
      if (out.length <= IMAGE_MAX) break;
    }
  } catch (e) {
    throw userError('No se pudo preparar la imagen para WhatsApp (formato no reconocido). Envíela como JPG o PNG.');
  }
  if (out.length > IMAGE_MAX) throw userError('La imagen supera los 5 MB que permite WhatsApp incluso reducida.');
  return { buffer: out, mimeType: 'image/jpeg', filename: withExt(filename, 'jpg') };
}

/**
 * Devuelve { buffer, mimeType, filename, type } listo para la Cloud API, o
 * lanza un error 400 con un mensaje para el usuario si no se puede.
 */
async function normalizeWhatsAppMedia({ type, buffer, mimeType, filename }) {
  const mime = baseMime(mimeType);
  const name = filename || 'archivo';

  if (type === 'image') {
    const converted = await toWhatsAppImage(buffer, mime, name);
    return converted ? { ...converted, type } : { buffer, mimeType: mime, filename: name, type };
  }

  if (type === 'audio') {
    if (mime === 'audio/webm' || mime === 'video/webm' || /\.webm$/i.test(name)) {
      const ogg = remuxWebmOpusToOgg(buffer);
      if (ogg.length > AV_MAX) throw userError('El audio supera los 16 MB que permite WhatsApp.');
      return { buffer: ogg, mimeType: 'audio/ogg', filename: withExt(name, 'ogg'), type };
    }
    // WAV u otro formato: WhatsApp no lo reproduce como nota de voz; va como archivo.
    if (!AUDIO_OK.includes(mime)) return { buffer, mimeType: mime || 'application/octet-stream', filename: name, type: 'document' };
    if (buffer.length > AV_MAX) throw userError('El audio supera los 16 MB que permite WhatsApp.');
    return { buffer, mimeType: mime === 'audio/mp3' ? 'audio/mpeg' : mime, filename: name, type };
  }

  if (type === 'video') {
    // MOV/WebM: no hay conversión de video; se envía como archivo.
    if (!VIDEO_OK.includes(mime)) return { buffer, mimeType: mime || 'application/octet-stream', filename: name, type: 'document' };
    if (buffer.length > AV_MAX) throw userError('El video supera los 16 MB que permite WhatsApp.');
  }

  return { buffer, mimeType: mime || 'application/octet-stream', filename: name, type };
}

module.exports = { normalizeWhatsAppMedia, remuxWebmOpusToOgg, opusPacketSamples, oggCrc };
