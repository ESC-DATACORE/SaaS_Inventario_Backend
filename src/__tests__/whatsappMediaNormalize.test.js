const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const {
  normalizeWhatsAppMedia, remuxWebmOpusToOgg, opusPacketSamples, oggCrc,
} = require('../services/whatsappMediaNormalize');

// Grabado con MediaRecorder de Chromium (audio/webm;codecs=opus), 2 s de tono.
const webm = fs.readFileSync(path.join(__dirname, 'fixtures', 'chrome-opus.webm'));

function readOggPages(buf) {
  const pages = [];
  let pos = 0;
  while (pos < buf.length) {
    expect(buf.slice(pos, pos + 4).toString('latin1')).toBe('OggS');
    const segs = buf[pos + 26];
    let bodyLen = 0;
    for (let i = 0; i < segs; i++) bodyLen += buf[pos + 27 + i];
    const len = 27 + segs + bodyLen;
    const page = Buffer.from(buf.slice(pos, pos + len));
    const crc = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    pages.push({
      headerType: buf[pos + 5],
      granule: Number(buf.readBigInt64LE(pos + 6)),
      seq: buf.readUInt32LE(pos + 18),
      crcOk: oggCrc(page) === crc,
      body: buf.slice(pos + 27 + segs, pos + len),
    });
    pos += len;
  }
  return pages;
}

describe('remuxWebmOpusToOgg', () => {
  test('produce un Ogg Opus válido con los paquetes del WebM', () => {
    const pages = readOggPages(remuxWebmOpusToOgg(webm));
    expect(pages.length).toBeGreaterThan(10);
    expect(pages[0].body.slice(0, 8).toString('latin1')).toBe('OpusHead');
    expect(pages[0].headerType).toBe(0x02);
    expect(pages[1].body.slice(0, 8).toString('latin1')).toBe('OpusTags');
    expect(pages[pages.length - 1].headerType).toBe(0x04);
    pages.forEach((p, i) => {
      expect(p.crcOk).toBe(true);
      expect(p.seq).toBe(i);
    });
    // granule creciente y cercano a los ~2 s grabados (48 kHz)
    for (let i = 3; i < pages.length; i++) expect(pages[i].granule).toBeGreaterThan(pages[i - 1].granule);
    const seconds = pages[pages.length - 1].granule / 48000;
    expect(seconds).toBeGreaterThan(1);
    expect(seconds).toBeLessThan(3);
  });

  test('rechaza un archivo que no es WebM/Opus', () => {
    expect(() => remuxWebmOpusToOgg(Buffer.from('no es audio'))).toThrow(/vacío o dañado/);
  });

  test('cuenta muestras por la cabecera TOC de Opus', () => {
    expect(opusPacketSamples(Buffer.from([0xfc]))).toBe(960); // CELT 20 ms, 1 trama
    expect(opusPacketSamples(Buffer.from([0x18]))).toBe(2880); // SILK 60 ms, 1 trama
    expect(opusPacketSamples(Buffer.from([0x0b, 0x03]))).toBe(2880); // SILK 20 ms, código 3 con 3 tramas
    expect(opusPacketSamples(Buffer.from([0xfd]))).toBe(1920); // 2 tramas de 20 ms
  });
});

describe('normalizeWhatsAppMedia', () => {
  test('audio WebM del navegador → audio/ogg con extensión .ogg', async () => {
    const r = await normalizeWhatsAppMedia({
      type: 'audio', buffer: webm, mimeType: 'audio/webm;codecs=opus', filename: 'audio-1.webm',
    });
    expect(r).toMatchObject({ type: 'audio', mimeType: 'audio/ogg', filename: 'audio-1.ogg' });
    expect(r.buffer.slice(0, 4).toString('latin1')).toBe('OggS');
  });

  test('audio ya aceptado pasa igual; mp3 se nombra audio/mpeg', async () => {
    const buf = Buffer.from('x');
    const r = await normalizeWhatsAppMedia({ type: 'audio', buffer: buf, mimeType: 'audio/mp3', filename: 'a.mp3' });
    expect(r).toMatchObject({ type: 'audio', mimeType: 'audio/mpeg', filename: 'a.mp3' });
    expect(r.buffer).toBe(buf);
  });

  test('WAV y video MOV se envían como documento', async () => {
    const wav = await normalizeWhatsAppMedia({ type: 'audio', buffer: Buffer.from('x'), mimeType: 'audio/wav', filename: 'a.wav' });
    expect(wav.type).toBe('document');
    const mov = await normalizeWhatsAppMedia({ type: 'video', buffer: Buffer.from('x'), mimeType: 'video/quicktime', filename: 'v.mov' });
    expect(mov.type).toBe('document');
  });

  test('JPEG pequeño pasa sin tocar; WebP se convierte a JPEG', async () => {
    const jpeg = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#f00' } }).jpeg().toBuffer();
    const same = await normalizeWhatsAppMedia({ type: 'image', buffer: jpeg, mimeType: 'image/jpeg', filename: 'f.jpg' });
    expect(same.buffer).toBe(jpeg);

    const webp = await sharp({ create: { width: 20, height: 20, channels: 4, background: '#0f08' } }).webp().toBuffer();
    const r = await normalizeWhatsAppMedia({ type: 'image', buffer: webp, mimeType: 'image/webp', filename: 'foto.webp' });
    expect(r).toMatchObject({ type: 'image', mimeType: 'image/jpeg', filename: 'foto.jpg' });
    expect((await sharp(r.buffer).metadata()).format).toBe('jpeg');
  });

  test('imagen que no se puede leer da error 400 con mensaje', async () => {
    await expect(normalizeWhatsAppMedia({
      type: 'image', buffer: Buffer.from('nada'), mimeType: 'image/gif', filename: 'x.gif',
    })).rejects.toMatchObject({ status: 400 });
  });
});
