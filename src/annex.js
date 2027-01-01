/**
 * Annex filename helpers.
 *
 * Annex files are content-addressed and may be served directly by nginx, so
 * the extension must both let nginx pick a sensible Content-Type and never
 * turn an untrusted attachment into active content on the app's origin
 * (HTML, SVG, JavaScript, ...). Anything not on the safe list becomes `.bin`.
 */

const SAFE_EXTENSIONS = new Set([
  'bin',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'tif',
  'tiff',
  'avif',
  'pdf',
  'txt',
  'csv',
  'md',
  'json',
  'zip',
  'gz',
  'tar',
  '7z',
  'rar',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'rtf',
  'mp3',
  'ogg',
  'wav',
  'm4a',
  'mp4',
  'webm',
  'mov',
  'eml',
]);

const EXT_BY_MIME = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
  ['image/x-icon', 'ico'],
  ['image/vnd.microsoft.icon', 'ico'],
  ['image/tiff', 'tiff'],
  ['image/avif', 'avif'],
  ['application/pdf', 'pdf'],
  ['text/plain', 'txt'],
  ['text/csv', 'csv'],
  ['text/markdown', 'md'],
  ['application/json', 'json'],
  ['application/zip', 'zip'],
  ['application/gzip', 'gz'],
  ['application/x-tar', 'tar'],
  ['application/x-7z-compressed', '7z'],
  ['application/x-rar-compressed', 'rar'],
  ['application/vnd.rar', 'rar'],
  ['application/msword', 'doc'],
  [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'docx',
  ],
  ['application/vnd.ms-excel', 'xls'],
  [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'xlsx',
  ],
  ['application/vnd.ms-powerpoint', 'ppt'],
  [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'pptx',
  ],
  ['application/vnd.oasis.opendocument.text', 'odt'],
  ['application/vnd.oasis.opendocument.spreadsheet', 'ods'],
  ['application/vnd.oasis.opendocument.presentation', 'odp'],
  ['application/rtf', 'rtf'],
  ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['audio/mp4', 'm4a'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['message/rfc822', 'eml'],
]);

const MIME_BY_EXT = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['bmp', 'image/bmp'],
  ['ico', 'image/x-icon'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['avif', 'image/avif'],
  ['pdf', 'application/pdf'],
  ['txt', 'text/plain; charset=utf-8'],
  ['csv', 'text/csv; charset=utf-8'],
  ['md', 'text/markdown; charset=utf-8'],
  ['json', 'application/json'],
  ['zip', 'application/zip'],
  ['gz', 'application/gzip'],
  ['tar', 'application/x-tar'],
  ['7z', 'application/x-7z-compressed'],
  ['rar', 'application/vnd.rar'],
  ['doc', 'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt', 'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['odt', 'application/vnd.oasis.opendocument.text'],
  ['ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['odp', 'application/vnd.oasis.opendocument.presentation'],
  ['rtf', 'application/rtf'],
  ['mp3', 'audio/mpeg'],
  ['ogg', 'audio/ogg'],
  ['wav', 'audio/wav'],
  ['m4a', 'audio/mp4'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['eml', 'message/rfc822'],
  ['bin', 'application/octet-stream'],
]);

/**
 * Pick a conservative, nginx-friendly extension for an annex file.
 * @param {{ filename?: string, mimetype?: string }} attachment
 * @returns {string}
 */
export function extensionForAttachment(attachment) {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(String(attachment?.filename || ''));
  if (match) {
    const ext = match[1].toLowerCase();
    if (SAFE_EXTENSIONS.has(ext)) return ext;
  }
  const byMime = EXT_BY_MIME.get(
    String(attachment?.mimetype || '').trim().toLowerCase(),
  );
  if (byMime) return byMime;
  return 'bin';
}

/**
 * @param {string} extension without leading dot
 * @returns {string}
 */
export function mimeForExtension(extension) {
  return (
    MIME_BY_EXT.get(String(extension || '').toLowerCase()) ||
    'application/octet-stream'
  );
}

/**
 * Resolve a MIME type from the part header, falling back to the filename.
 * @param {{ filename?: string, mimeType?: string }} attachment
 * @returns {string}
 */
export function resolveAttachmentMimeType(attachment) {
  const given = String(attachment?.mimeType || '').trim().toLowerCase();
  if (given && given !== 'application/octet-stream') return given;
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(String(attachment?.filename || ''));
  if (match) {
    const byExt = MIME_BY_EXT.get(match[1].toLowerCase());
    if (byExt && byExt !== 'application/octet-stream') return byExt.split(';')[0];
  }
  return given || 'application/octet-stream';
}
