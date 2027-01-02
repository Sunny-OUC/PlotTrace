'use strict';
const os = require('os');
const path = require('path');
const {clear, id} = require('./cache');

// The uninstall hook runs outside the extension host, without ExtensionContext.
function userDirectory() {
  const env = process.env;
  const app = /insiders/i.test(process.execPath) ? 'Code - Insiders' : 'Code';
  if (env.VSCODE_PORTABLE) return path.join(env.VSCODE_PORTABLE, 'user-data', 'User');
  const config = process.platform === 'win32' ? env.APPDATA : process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(config, app, 'User');
}

clear(path.join(userDirectory(), 'globalStorage', id));
