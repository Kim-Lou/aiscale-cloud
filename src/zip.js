import { crc32, deflateRawSync } from 'node:zlib';

// ZIP32 only. Names are internal, and an export is bounded to 100 photos.
// Keep just the central directory in memory while streaming stored JPG entries.
export class ZipWriter {
  #directory = [];
  #offset = 0;

  *add(name, data, compress = false) {
    const path = Buffer.from(name);
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const body = compress ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30 + path.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(compress ? 8 : 0, 8);
    local.writeUInt16LE(33, 12); // DOS date 1980-01-01
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(path.length, 26);
    path.copy(local, 30);

    const central = Buffer.alloc(46 + path.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(this.#offset, 42);
    path.copy(central, 46);
    this.#directory.push(central);
    this.#offset += local.length + body.length;
    yield local;
    yield body;
  }

  *finish() {
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.#directory.length, 8);
    end.writeUInt16LE(this.#directory.length, 10);
    end.writeUInt32LE(this.#directory.reduce((sum, item) => sum + item.length, 0), 12);
    end.writeUInt32LE(this.#offset, 16);
    yield* this.#directory;
    yield end;
  }
}

// The outer ZIP stores precompressed photos and small documents as-is.
export function storedZipSize(entries) {
  return entries.reduce((sum, { name, size }) => sum + 30 + 46 + 2 * Buffer.byteLength(name) + size, 22);
}

export function zipBuffer(entries) {
  const zip = new ZipWriter();
  const parts = [];
  for (const { name, data } of entries) parts.push(...zip.add(name, data, true));
  return Buffer.concat([...parts, ...zip.finish()]);
}
