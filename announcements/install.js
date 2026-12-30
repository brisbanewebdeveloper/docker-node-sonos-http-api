'use strict';

const fs = require('node:fs');
const path = require('node:path');

function install(root) {
  for (const name of ['say', 'sayall', 'saypreset', 'clip', 'clipall', 'clippreset']) {
    const file = path.join(root, 'lib/actions', name + '.js');
    const source = fs.readFileSync(file, 'utf8');
    const scope = name.endsWith('all') ? 'all' : name.endsWith('preset') ? 'preset' : 'room';
    const registration = /api\.registerAction\('(\w+)', (\w+)\);/;
    if (source.match(registration)?.[1] !== name) throw new Error('Unexpected action ' + name);
    fs.writeFileSync(file, source.replace(registration,
      "api.registerAction('$1', require('../helpers/announcement-manager').wrap('" + scope + "', $2));"));
  }
  for (const [file, scope] of [['single-player', 'room'], ['all-player', 'all'], ['preset', 'preset']]) {
    fs.writeFileSync(path.join(root, 'lib/helpers', file + '-announcement.js'),
      "module.exports = require('./announcement-manager')." + scope + ";\n");
  }
}

if (require.main === module) install(process.cwd());
module.exports = install;
