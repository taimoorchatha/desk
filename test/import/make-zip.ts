// Builds a small zip in memory, so tests can make hostile ones (names outside
// the zip, links, folders that lock themselves, sizes that lie) without a zip
// program or a dependency. Format: PKWARE's APPNOTE.TXT, local headers then the central
// directory then its end record.
import { crc32, deflateRawSync } from "node:zlib";

// deflate: compressed, so a small zip can unpack big. declaredSize: what the
// headers claim it unzips to. mode: the unix mode, folder bits included.
export type ZipEntry = { name: string; data: string | Buffer; link?: true; deflate?: true; declaredSize?: number; mode?: number };

const UNIX_MADE = 0x031e; // made by Unix, version 3.0
const NEEDED = 20;
const DEFLATE = 8;
const JAN_1_1980 = 0x21;

export function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const raw = Buffer.from(entry.data);
    const data = entry.deflate ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const method = entry.deflate ? DEFLATE : 0;
    const declared = entry.declaredSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(NEEDED, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(JAN_1_1980, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(UNIX_MADE, 4);
    central.writeUInt16LE(NEEDED, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(JAN_1_1980, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    const mode = entry.mode ?? (entry.link ? 0o120777 : 0o100644);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
