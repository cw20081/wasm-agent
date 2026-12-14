// Deterministic .tar.gz packaging for standard workspace plugins.
//
// A standard installable plugin is manifest.json + one archive asset:
// the manifest pins the archive by SHA-256 and references it by a URL
// relative to the manifest (workspaceArchives), so hosting the two files
// side by side (e.g. one GitHub release) is enough for Settings import.
// This packs the plugin files (everything except manifest.json) with
// sorted paths, fixed mtime/owner/mode and a zero gzip timestamp, so
// rebuilding the same assets yields byte-identical archives.
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';

function ustarHeader(path, size) {
  let name = path, prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = path.lastIndexOf('/', path.length - 100);
    if (cut < 0 || Buffer.byteLength(path.slice(0, cut)) > 155)
      throw new Error(`path too long for ustar archive: ${path}`);
    prefix = path.slice(0, cut);
    name = path.slice(cut + 1);
  }
  const header = Buffer.alloc(512);
  const field = (text, offset, length) =>
    header.write(text, offset, length, 'utf8');
  const octal = (value, offset, length) =>
    field(value.toString(8).padStart(length - 1, '0') + '\0', offset, length);
  field(name, 0, 100);
  octal(0o644, 100, 8);        // mode
  octal(0, 108, 8);            // uid
  octal(0, 116, 8);            // gid
  octal(size, 124, 12);
  octal(0, 136, 12);           // mtime: epoch, deterministic
  header.fill(0x20, 148, 156); // checksum field counts as spaces
  field('0', 156, 1);          // regular file; no directory entries
  field('ustar\0', 257, 6);
  field('00', 263, 2);
  octal(0, 329, 8);            // devmajor
  octal(0, 337, 8);            // devminor
  if (prefix) field(prefix, 345, 155);
  let sum = 0;
  for (const byte of header) sum += byte;
  field(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return header;
}

// files: [{path, bytes}] with plugin-relative paths (no manifest.json).
// Returns {bytes, sha256} of the .tar.gz.
export function packTarGz(files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
  const parts = [];
  for (const {path, bytes} of sorted) {
    if (path === 'manifest.json' || path.startsWith('/') ||
        path.split('/').includes('..'))
      throw new Error(`invalid plugin archive path: ${path}`);
    parts.push(ustarHeader(path, bytes.length), bytes);
    const pad = (512 - (bytes.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024)); // end-of-archive marker
  const bytes = gzipSync(Buffer.concat(parts), {level: 9, mtime: 0});
  return {bytes, sha256: createHash('sha256').update(bytes).digest('hex')};
}

export function archiveFileName(id, version) {
  return `${id}-plugin-${version}.tar.gz`;
}
