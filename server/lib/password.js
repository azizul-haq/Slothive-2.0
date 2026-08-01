const crypto = require('crypto');

const KEY_LEN = 64;

function hash(plainText) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plainText, salt, KEY_LEN).toString('hex');
  return `${salt}:${derived}`;
}

function verify(plainText, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, derivedHex] = stored.split(':');
  const derived = crypto.scryptSync(plainText, salt, KEY_LEN);
  const storedBuf = Buffer.from(derivedHex, 'hex');
  return storedBuf.length === derived.length && crypto.timingSafeEqual(derived, storedBuf);
}

module.exports = { hash, verify };
