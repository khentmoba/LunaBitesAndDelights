// Records a successful TypeScript build so `build-if-needed.js` can skip a
// duplicate tsc without trusting a possibly partial lib/ from a failed build.
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function writeStamp(rootDir = join(__dirname, '..')) {
  const lib = join(rootDir, 'lib');
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, '.build-stamp'), `${Date.now()}\n`);
}

if (require.main === module) writeStamp();

module.exports = { writeStamp };
