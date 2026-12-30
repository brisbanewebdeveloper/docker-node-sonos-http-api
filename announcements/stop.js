'use strict';

module.exports = function register(api) {
  api.registerAction('stopannouncement', async (player, values) => {
    const [scope, name] = values;
    if (!['room', 'all', 'preset'].includes(scope) || values.length !== (scope === 'all' ? 1 : 2)) {
      throw new Error('Expected /stopannouncement/all or /stopannouncement/{room|preset}/name');
    }
    const target = name && decodeURIComponent(name);
    if (scope !== 'all' && !target.trim()) throw new Error('Missing announcement target');
    return require('../helpers/announcement-manager').stop(player.system, scope, target);
  });
};
