const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ALLOWED_EXTENSIONS, validateMagicBytes } = require('./fileValidation');
const { getSetting } = require('./settings');

const SUBMISSION_DIR = path.join(__dirname, '..', 'uploads', 'submissions');

function getMaxFileSize() {
  const mb = getSetting('MAX_UPLOAD_MB') || 20;
  return mb * 1024 * 1024;
}

// Ensure directory exists
fs.mkdirSync(SUBMISSION_DIR, { recursive: true });

function saveUploadedFile(fileObj) {
  // fileObj: { name, type, data } where data is base64 string or dataUrl
  if (!fileObj || typeof fileObj !== 'object') {
    throw Object.assign(new Error('Invalid file object.'), { status: 400 });
  }

  const { name, type, data } = fileObj;
  if (!name || typeof name !== 'string') {
    throw Object.assign(new Error('File name is required.'), { status: 400 });
  }

  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw Object.assign(
      new Error(`File "${name}" has an unsupported format. Allowed: PDF, PPT, PPTX, DOC, DOCX, TXT.`),
      { status: 400 }
    );
  }

  if (!data || typeof data !== 'string') {
    throw Object.assign(new Error(`File data missing for "${name}".`), { status: 400 });
  }

  let base64Data = data;
  if (data.startsWith('data:')) {
    const commaIndex = data.indexOf(',');
    if (commaIndex === -1) {
      throw Object.assign(new Error(`Malformed file data for "${name}".`), { status: 400 });
    }
    base64Data = data.substring(commaIndex + 1);
  }

  const buffer = Buffer.from(base64Data, 'base64');

  const maxBytes = getMaxFileSize();
  if (buffer.length > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw Object.assign(
      new Error(`File "${name}" exceeds the maximum allowed size of ${maxMb}MB.`),
      { status: 400 }
    );
  }

  if (!validateMagicBytes(buffer, ext)) {
    throw Object.assign(
      new Error(`File "${name}" content does not match its ${ext} extension signature.`),
      { status: 400 }
    );
  }

  const randomPrefix = crypto.randomBytes(16).toString('hex');
  const sanitizedOriginal = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const storedName = `${Date.now()}_${randomPrefix}_${sanitizedOriginal}`;
  const fullPath = path.join(SUBMISSION_DIR, storedName);

  fs.writeFileSync(fullPath, buffer);

  return {
    originalName: name,
    storedName,
    fileSize: buffer.length,
    mimeType: type || 'application/octet-stream',
  };
}

function getFilePath(storedName) {
  const sanitized = path.basename(storedName);
  return path.join(SUBMISSION_DIR, sanitized);
}

function deleteStoredFile(storedName) {
  try {
    const fp = getFilePath(storedName);
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
  } catch (err) {
    console.error('Error deleting file:', storedName, err);
  }
}

module.exports = {
  SUBMISSION_DIR,
  saveUploadedFile,
  getFilePath,
  deleteStoredFile,
};
