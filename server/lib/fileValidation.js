const path = require('path');

const { getSetting } = require('./settings');

function getMaxFileSize() {
  const mb = getSetting('MAX_UPLOAD_MB') || 20;
  return mb * 1024 * 1024;
}

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB default fallback
const MAX_FILES = 5;

// Allowed extensions and MIME types
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.ppt', '.pptx', '.doc', '.docx', '.txt']);

function validateMagicBytes(buffer, ext) {
  if (!buffer || buffer.length === 0) return false;

  const lowerExt = ext.toLowerCase();

  // PDF: starts with %PDF- (0x25 0x50 0x44 0x46)
  if (lowerExt === '.pdf') {
    return buffer.length >= 4 &&
      buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (lowerExt === '.png') {
    return buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47 &&
      buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A;
  }

  // JPEG: FF D8 FF
  if (lowerExt === '.jpg' || lowerExt === '.jpeg') {
    return buffer.length >= 3 &&
      buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
  }

  // WEBP: RIFF....WEBP (52 49 46 46 .... 57 45 42 50)
  if (lowerExt === '.webp') {
    return buffer.length >= 12 &&
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50;
  }

  // PPTX / DOCX: OpenXML ZIP container: starts with PK\x03\x04
  if (lowerExt === '.pptx' || lowerExt === '.docx') {
    return buffer.length >= 4 &&
      buffer[0] === 0x50 && buffer[1] === 0x4B && buffer[2] === 0x03 && buffer[3] === 0x04;
  }

  // PPT / DOC: Legacy Microsoft Office OLE Compound Document: D0 CF 11 E0 A1 B1 1A E1
  if (lowerExt === '.ppt' || lowerExt === '.doc') {
    return buffer.length >= 8 &&
      buffer[0] === 0xD0 && buffer[1] === 0xCF && buffer[2] === 0x11 && buffer[3] === 0xE0 &&
      buffer[4] === 0xA1 && buffer[5] === 0xB1 && buffer[6] === 0x1A && buffer[7] === 0xE1;
  }

  // TXT: Plain text, should not contain null bytes in first 512 bytes
  if (lowerExt === '.txt') {
    const checkLen = Math.min(buffer.length, 512);
    for (let i = 0; i < checkLen; i++) {
      if (buffer[i] === 0) return false;
    }
    return true;
  }

  return false;
}

const ALLOWED_DOMAINS = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'drive.google.com',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'fb.watch',
];

function validateVideoUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return { valid: false, message: 'URL is required.' };
  const trimmed = urlStr.trim();
  if (!trimmed) return { valid: false, message: 'URL cannot be empty.' };

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, message: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, message: 'Video link must use secure HTTPS protocol.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isAllowedHost = ALLOWED_DOMAINS.some((domain) => hostname === domain || hostname.endsWith('.' + domain));

  if (!isAllowedHost) {
    return {
      valid: false,
      message: 'Video link must be hosted on YouTube, Google Drive, or Facebook (fb.watch).',
    };
  }

  return { valid: true, url: trimmed };
}

// Anti-formula injection for spreadsheet export
function sanitizeForExcel(value) {
  if (value == null) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

module.exports = {
  MAX_FILE_SIZE,
  getMaxFileSize,
  MAX_FILES,
  ALLOWED_EXTENSIONS,
  validateMagicBytes,
  validateVideoUrl,
  sanitizeForExcel,
};
