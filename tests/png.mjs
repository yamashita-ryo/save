// テスト用の最小PNG入出力（RGBA/RGB 8bit・非インターレースのみ）。
import zlib from 'node:zlib';

const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function encodePng(rgba, w, h, scale = 1) {
  const W = w * scale, H = h * scale;
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const s = ((Math.floor(y / scale)) * w + Math.floor(x / scale)) * 4;
      const d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = rgba[s]; raw[d + 1] = rgba[s + 1]; raw[d + 2] = rgba[s + 2]; raw[d + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export function decodePng(buf) {
  let p = 8, w = 0, h = 0, ct = 0, bd = 0, plte = null; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; if (d[12]) throw new Error('interlace未対応'); }
    else if (type === 'PLTE') plte = d; else if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 1;
  if (bd !== 8 && ct !== 3 && ct !== 0) throw new Error('8bit以外は未対応');
  const low = ct === 3 || (ct === 0 && bd < 8);
  const stride = low ? Math.ceil(w * bd / 8) : w * bpp, step = low ? 1 : bpp;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= step ? px[y * stride + x - step] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= step && y ? px[(y - 1) * stride + x - step] : 0;
      let r = v;
      if (f === 1) r = v + a; else if (f === 2) r = v + b; else if (f === 3) r = v + ((a + b) >> 1);
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      px[y * stride + x] = r & 255;
    }
  }
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    if (low) {
      const bitsPer = bd, perByte = 8 / bitsPer, byte = px[y * stride + Math.floor(x / perByte)];
      const i = (byte >> (8 - bitsPer - (x % perByte) * bitsPer)) & ((1 << bitsPer) - 1);
      if (ct === 3) { out[o] = plte[i * 3]; out[o + 1] = plte[i * 3 + 1]; out[o + 2] = plte[i * 3 + 2]; }
      else { const g = Math.round(i * 255 / ((1 << bitsPer) - 1)); out[o] = out[o + 1] = out[o + 2] = g; }
      out[o + 3] = 255;
    } else {
      const s = y * stride + x * bpp;
      out[o] = px[s]; out[o + 1] = px[s + (bpp > 1 ? 1 : 0)]; out[o + 2] = px[s + (bpp > 1 ? 2 : 0)]; out[o + 3] = bpp === 4 ? px[s + 3] : 255;
    }
  }
  return { w, h, data: out };
}
