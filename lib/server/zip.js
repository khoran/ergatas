// Minimal ZIP writer (no dependencies): builds a standard .zip in memory from
// { name, data } entries using Node's zlib (deflate + crc32, Node >= 22.2).
// Enough for small generated bundles such as the grants evidence export; not a
// general-purpose archiver (no streaming, no ZIP64: total size must stay < 4 GB).
import zlib from 'zlib';

function dosDateTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
}

/**
 * @param {Array<{name: string, data: Buffer|string}>} entries  file paths use "/"
 * @param {Date} [when]  modification time stamped on every entry
 * @returns {Buffer} the .zip file
 */
export function buildZip(entries, when = new Date()) {
    const { time, date } = dosDateTime(when);
    const locals = [], centrals = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.from(e.name, 'utf8');
        const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
        const deflated = zlib.deflateRawSync(raw, { level: 9 });
        const stored = deflated.length >= raw.length;          // keep whichever is smaller
        const body = stored ? raw : deflated;
        const crc = zlib.crc32(raw) >>> 0;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);   // local file header signature
        local.writeUInt16LE(20, 4);           // version needed
        local.writeUInt16LE(0x0800, 6);       // flags: UTF-8 names
        local.writeUInt16LE(stored ? 0 : 8, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        locals.push(local, name, body);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); // central directory header signature
        central.writeUInt16LE(20, 4);         // version made by
        central.writeUInt16LE(20, 6);         // version needed
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(stored ? 0 : 8, 10);
        central.writeUInt16LE(time, 12);
        central.writeUInt16LE(date, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30);         // extra length
        central.writeUInt16LE(0, 32);         // comment length
        central.writeUInt16LE(0, 34);         // disk number
        central.writeUInt16LE(0, 36);         // internal attributes
        central.writeUInt32LE(0, 38);         // external attributes
        central.writeUInt32LE(offset, 42);    // local header offset
        centrals.push(central, name);

        offset += local.length + name.length + body.length;
    }
    const cdSize = centrals.reduce((s, b) => s + b.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);         // end of central directory
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, ...centrals, end]);
}
