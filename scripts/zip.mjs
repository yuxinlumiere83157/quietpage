import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

export const FIXED_ZIP_META = Object.freeze({
  dosTime: 0x0000, // 00:00:00
  dosDate: 0x0021, // 1980-01-01
  isoTime: '1980-01-01T00:00:00Z',
  versionMadeBy: 0x0314, // Unix (3) + ZIP 2.0 (20)
  versionNeeded: 20, // ZIP 2.0
  flags: 0x0800, // UTF-8 filename encoding
  method: 8, // DEFLATE
  deflateLevel: 9,
  deflateMemLevel: 8,
  deflateWindowBits: 15,
  internalAttrs: 0x0000,
  externalAttrs: 0x81a40000, // Unix regular file mode 0644 (0o100644 << 16)
  unixMode: '0644',
  order: 'ascii',
});

export function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeZipPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('ZIP entry path must be a non-empty string');
  }
  const normalized = rawPath.replaceAll('\\', '/');
  if (
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    normalized.includes('\0') ||
    normalized.includes('//')
  ) {
    throw new Error(`Invalid ZIP entry path: ${rawPath}`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe ZIP entry path: ${rawPath}`);
  }
  return normalized;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function formatCrc32(value) {
  return (value >>> 0).toString(16).padStart(8, '0');
}

/**
 * Create a byte-for-byte deterministic ZIP archive using Node's built-in zlib.
 * Entries are normalized to POSIX paths, sorted in ASCII code-point order,
 * stamped with 1980-01-01T00:00:00Z, Unix mode 0644, UTF-8 flag, and DEFLATE level 9.
 *
 * @param {Array<{ name: string, data: Buffer | Uint8Array }>} rawEntries
 * @returns {{ buffer: Buffer, entries: Array<{ path: string, bytes: number, compressedBytes: number, crc32: string, sha256: string }> }}
 */
export function createDeterministicZip(rawEntries) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new Error('ZIP archive requires at least one entry');
  }
  if (rawEntries.length > 0xffff) {
    throw new Error('ZIP archive exceeds standard 16-bit entry count limit');
  }

  const seen = new Set();
  const normalized = rawEntries.map((entry) => {
    const name = normalizeZipPath(entry?.name);
    if (seen.has(name)) {
      throw new Error(`Duplicate ZIP entry path: ${name}`);
    }
    seen.add(name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    return { name, data };
  });

  normalized.sort((a, b) => compareAscii(a.name, b.name));

  const localParts = [];
  const centralParts = [];
  const manifest = [];
  let offset = 0;

  for (const { name, data } of normalized) {
    const nameBytes = Buffer.from(name, 'utf8');
    const checksum = crc32(data) >>> 0;
    const compressed = deflateRawSync(data, {
      level: FIXED_ZIP_META.deflateLevel,
      memLevel: FIXED_ZIP_META.deflateMemLevel,
      windowBits: FIXED_ZIP_META.deflateWindowBits,
    });

    if (data.length > 0xffffffff || compressed.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error(`ZIP entry exceeds 32-bit ZIP format limit: ${name}`);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(FIXED_ZIP_META.versionNeeded, 4);
    localHeader.writeUInt16LE(FIXED_ZIP_META.flags, 6);
    localHeader.writeUInt16LE(FIXED_ZIP_META.method, 8);
    localHeader.writeUInt16LE(FIXED_ZIP_META.dosTime, 10);
    localHeader.writeUInt16LE(FIXED_ZIP_META.dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(FIXED_ZIP_META.versionMadeBy, 4);
    centralHeader.writeUInt16LE(FIXED_ZIP_META.versionNeeded, 6);
    centralHeader.writeUInt16LE(FIXED_ZIP_META.flags, 8);
    centralHeader.writeUInt16LE(FIXED_ZIP_META.method, 10);
    centralHeader.writeUInt16LE(FIXED_ZIP_META.dosTime, 12);
    centralHeader.writeUInt16LE(FIXED_ZIP_META.dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(FIXED_ZIP_META.internalAttrs, 36);
    centralHeader.writeUInt32LE(FIXED_ZIP_META.externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBytes, compressed);
    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;

    manifest.push({
      path: name,
      bytes: data.length,
      compressedBytes: compressed.length,
      crc32: formatCrc32(checksum),
      sha256: sha256Hex(data),
    });
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return {
    buffer: Buffer.concat([...localParts, centralBuffer, eocd]),
    entries: manifest,
  };
}

/**
 * Parse and integrity-verify a standard ZIP archive (STORE or DEFLATE).
 * Verifies EOCD, Central Directory, Local File Headers, entry sizes, and CRC-32.
 *
 * @param {Buffer | Uint8Array} rawBuffer
 * @returns {Array<{
 *   name: string,
 *   data: Buffer,
 *   bytes: number,
 *   compressedBytes: number,
 *   crc32: string,
 *   sha256: string,
 *   method: number,
 *   flags: number,
 *   modTime: number,
 *   modDate: number,
 *   versionMadeBy: number,
 *   externalAttrs: number,
 *   extraLength: number
 * }>}
 */
export function readZip(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  if (buf.length < 22) {
    throw new Error('Invalid ZIP: buffer too short for EOCD');
  }

  const minEocdOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLength = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLength === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP: End of Central Directory not found');
  }

  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);
  if (diskEntries !== totalEntries) {
    throw new Error('Unsupported multi-disk ZIP archive');
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid ZIP: Central Directory extends past EOCD');
  }

  const entries = [];
  let pos = centralOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > centralOffset + centralSize) {
      throw new Error('Invalid ZIP: truncated Central Directory header');
    }
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid ZIP: bad Central Directory signature at offset ${pos}`);
    }

    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > centralOffset) {
      throw new Error(`Invalid ZIP: local header out of bounds for ${name}`);
    }
    if (buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP: bad local header signature for ${name}`);
    }
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    const localCrc = buf.readUInt32LE(localOffset + 14);
    const localCompSize = buf.readUInt32LE(localOffset + 18);
    const localUncompSize = buf.readUInt32LE(localOffset + 22);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const localName = buf
      .subarray(localOffset + 30, localOffset + 30 + localNameLen)
      .toString('utf8');
    if (localName !== name) {
      throw new Error(`Invalid ZIP: local header name mismatch (${localName} !== ${name})`);
    }
    if (localFlags !== flags || localMethod !== method) {
      throw new Error(`Invalid ZIP: local header flags/method mismatch for ${name}`);
    }
    // When bit 3 (data descriptor) is not set, local header sizes and CRC must match central directory
    if ((flags & 0x0008) === 0) {
      if (
        localCrc !== expectedCrc ||
        localCompSize !== compressedSize ||
        localUncompSize !== uncompressedSize
      ) {
        throw new Error(`Invalid ZIP: local header metadata mismatch for ${name}`);
      }
    }

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralOffset) {
      throw new Error(`Invalid ZIP: compressed data out of bounds for ${name}`);
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for ${name}: expected ${uncompressedSize}, got ${data.length}`,
      );
    }
    const actualCrc = crc32(data) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP CRC-32 mismatch for ${name}: expected ${formatCrc32(expectedCrc)}, got ${formatCrc32(actualCrc)}`,
      );
    }

    entries.push({
      name,
      data,
      bytes: data.length,
      compressedBytes: compressedSize,
      crc32: formatCrc32(actualCrc),
      sha256: sha256Hex(data),
      method,
      flags,
      modTime,
      modDate,
      versionMadeBy,
      externalAttrs,
      extraLength: extraLen,
    });
  }

  return entries;
}
