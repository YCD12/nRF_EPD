const { createHash } = require('node:crypto');

// Nordic init packet fixture. Only the device checks the signature.
module.exports = function applicationDat(bin) {
  const size = [];
  for (let n = bin.length; ; n >>>= 7) {
    size.push((n & 127) | (n > 127 ? 128 : 0));
    if (n <= 127) break;
  }
  const hash = createHash('sha256').update(bin).digest().reverse();
  const init = [8, 0xaa, 1, 16, 52, 26, 2, 0xa6, 2, 32, 0, 56, ...size, 66, 36, 8, 3, 18, 32, ...hash];
  const command = [8, 1, 18, init.length, ...init];
  const signed = [10, command.length, ...command, 16, 0, 26, 64, ...new Uint8Array(64)];
  return Uint8Array.of(18, signed.length, ...signed);
};
