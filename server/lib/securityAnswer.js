const password = require('./password');

// Answers are normalized (trim, collapse whitespace, lowercase) before
// hashing so "Dhaka " and "dhaka" match.
function normalize(answer) {
  return String(answer || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function hashAnswer(answer) {
  return password.hash(normalize(answer));
}

function verifyAnswer(answer, stored) {
  return password.verify(normalize(answer), stored);
}

module.exports = { normalize, hashAnswer, verifyAnswer };
