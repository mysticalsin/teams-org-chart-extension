/**
 * A ZIP writer (and a small reader for tests) in plain Node, no dependencies.
 * Copied from the v0.3.1 bundler (legacy/src/zip.js) and trimmed: same format
 * (APPNOTE 6.3.3, no Zip64, no encryption), plus readZip() so the tests can
 * read a package back without an external unzip tool.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;

/* Bit 11 turns on UTF-8 file names. This project's names are ASCII, but it
   costs one bit and keeps an accent from turning into garbage for whoever
   bundles something else with this module. */
const UTF8_FLAG = 0x800;

/* S_IFREG: the part of the unix mode that says "this is a regular file". The
   permission alone (0o755) is not enough -- `unzip` accepts it, but the Mac's
   own Finder extractor ignores a mode without the type bits and hands
   everything back as 0o644. Without these bits, start.command arrived without
   execute permission precisely for whoever extracts with two clicks, which is
   most people. */
const REGULAR_FILE = 0o100000;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0 ^ -1;
  for (let i = 0; i < bytes.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

/**
 * Date and time in the MS-DOS format, which is what the ZIP stores.
 *
 * They are two 16-bit fields, with a 2-second resolution and years from 1980.
 * Anything before 1980 does not fit, so it becomes 1980 -- a wrong clock on the
 * machine must not produce an invalid bundle.
 */
export function dosTimestamp(when) {
  const year = Math.max(1980, when.getFullYear());
  return {
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
  };
}

/**
 * Builds the whole ZIP in memory.
 *
 * entries: [{ name, content: Buffer, mode, date }]
 *   name  -> path inside the bundle, always with forward slashes
 *   mode  -> unix permission (0o755 on what has to be executable)
 */
export function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = entry.content;
    const compressed = deflateRawSync(raw);
    /* An already compressed file (png, zip) sometimes grows when deflated. In
       that case we store it as it is -- method 0. */
    const shrank = compressed.length < raw.length;
    const body = shrank ? compressed : raw;
    const method = shrank ? 8 : 0;
    const { time, date } = dosTimestamp(entry.date ?? new Date());
    const sum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4); // minimum version to extract
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // no extra field

    chunks.push(local, name, body);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    /* 0x03 in the high byte = created on Unix. It is what lets the external
       attributes field be read as a file permission. */
    header.writeUInt16LE(0x0314, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(UTF8_FLAG, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(sum, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(raw.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(0, 30); // extra
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk
    header.writeUInt16LE(0, 36); // internal attributes
    /* >>> 0 because JavaScript's << works on signed integers, and the mode
       0o100755 shifted 16 bits overflows into a negative number. */
    header.writeUInt32LE((((REGULAR_FILE | (entry.mode ?? 0o644)) & 0xffff) << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);

    central.push(header, name);
    offset += local.length + name.length + body.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, directory, end]);
}

/**
 * Reads a ZIP made by buildZip (or any plain ZIP without Zip64) through its
 * central directory. Returns [{ name, mode, content }]. Throws on a bad CRC.
 */
export function readZip(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === END_SIGNATURE) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('Not a ZIP file: end of central directory not found');
  const count = buffer.readUInt16LE(end + 10);
  let pos = buffer.readUInt32LE(end + 16);
  const out = [];
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(pos) !== CENTRAL_SIGNATURE) throw new Error('Bad central directory entry');
    const method = buffer.readUInt16LE(pos + 10);
    const sum = buffer.readUInt32LE(pos + 16);
    const size = buffer.readUInt32LE(pos + 20);
    const nameLength = buffer.readUInt16LE(pos + 28);
    const extraLength = buffer.readUInt16LE(pos + 30);
    const commentLength = buffer.readUInt16LE(pos + 32);
    const mode = (buffer.readUInt32LE(pos + 38) >>> 16) & 0o7777;
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLength);
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const body = buffer.subarray(dataStart, dataStart + size);
    const content = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    if (crc32(content) !== sum) throw new Error(`CRC mismatch for ${name}`);
    out.push({ name, mode, content });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}
