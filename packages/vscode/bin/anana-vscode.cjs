#!/usr/bin/env node
'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { version } = require('../package.json');
const vsix = path.join(__dirname, '..', 'artifacts', `anana-vscode-${version}.vsix`);
const [command = 'help', ...rest] = process.argv.slice(2);

/** code.cmd needs cmd.exe, which does not quote arguments; quote each one ourselves. */
function windowsCommand(args) {
  return args
    .map((arg) => {
      if (/["%\r\n]/.test(arg)) throw new Error(`Cannot pass ${JSON.stringify(arg)} to cmd.exe safely.`);
      return `"${arg}"`;
    })
    .join(' ');
}

if (command === 'path') {
  console.log(vsix);
} else if (command === 'install') {
  const flag = rest.indexOf('--cli');
  const cli = flag >= 0 ? rest[flag + 1] : 'code';
  if (!cli) {
    console.error('Pass an editor CLI after --cli, for example --cli code-insiders.');
    process.exit(2);
  }
  const result =
    process.platform === 'win32'
      ? spawnSync(windowsCommand([cli, '--install-extension', vsix]), { stdio: 'inherit', shell: true })
      : spawnSync(cli, ['--install-extension', vsix], { stdio: 'inherit' });
  if (result.error) {
    console.error(`Could not run "${cli}": ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
} else {
  console.log(`Usage:
  anana-vscode install [--cli code]   Install the AnanaScript extension into VS Code
  anana-vscode path                   Print the bundled VSIX path`);
}
