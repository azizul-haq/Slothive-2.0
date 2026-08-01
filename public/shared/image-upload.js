const MAX_BYTES = 5 * 1024 * 1024;

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not read image.'));
    el.src = src;
  });
}

export async function fileToUploadDataUrl(file, { maxDim = 800, quality = 0.85 } = {}) {
  if (!file) throw new Error('No file selected.');
  if (file.size > MAX_BYTES * 3) throw new Error('File is too large.');

  // Non-image files (e.g. PDF ID card) pass through unmodified.
  if (!file.type.startsWith('image/')) {
    const raw = await readAsDataUrl(file);
    if (raw.length > MAX_BYTES * 1.4) throw new Error('File is too large (max 5MB).');
    return raw;
  }

  // Downscale images through a canvas so phone photos stay under the limit.
  const img = await loadImage(await readAsDataUrl(file));
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);

  return canvas.toDataURL('image/jpeg', quality);
}
