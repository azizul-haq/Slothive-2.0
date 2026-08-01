const fs = require('fs');
const path = require('path');

const PUBLIC_ROOT = path.join(__dirname, '..', '..', 'public');

const ALLOWED_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};

const MAX_BYTES = 5 * 1024 * 1024;

// Persists a client-sent "data:<mime>;base64,<data>" URL under /public/uploads
// and returns its public path. No multipart parser needed.
function saveDataUrl(dataUrl, subfolder, filenamePrefix) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    throw Object.assign(new Error('Expected a data URL.'), { status: 400 });
  }
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) throw Object.assign(new Error('Malformed data URL.'), { status: 400 });

  const ext = ALLOWED_MIME[match[1]];
  if (!ext) throw Object.assign(new Error('Unsupported file type. Use PNG, JPG, WEBP, or PDF.'), { status: 400 });

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > MAX_BYTES) {
    throw Object.assign(new Error('File is too large (max 5MB).'), { status: 400 });
  }

  const dir = path.join(PUBLIC_ROOT, 'uploads', subfolder);
  fs.mkdirSync(dir, { recursive: true });

  const filename = `${filenamePrefix}-${Date.now()}${ext}`;
  fs.writeFileSync(path.join(dir, filename), buffer);

  return `/uploads/${subfolder}/${filename}`;
}

module.exports = { saveDataUrl };
