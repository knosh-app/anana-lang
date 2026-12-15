import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectPublicPackages } from '../../scripts/public-packages';
import { checkCLIConsumers } from './check-cli-consumers';

const root = fileURLToPath(new URL('../../', import.meta.url));
const packages = selectPublicPackages(process.argv.slice(2));
const evidence = process.env.GROUNDWORK_EVIDENCE_DIR ?? resolve(root, 'artifacts/package-check');
await mkdir(evidence, { recursive: true });
await mkdir(resolve(root, '.groundwork/tmp'), { recursive: true });
const consumer = await mkdtemp(resolve(root, '.groundwork/tmp/npm-consumer-'));
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));

function run(command: string[], cwd: string) {
  const result = Bun.spawnSync(command, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const output = Buffer.concat([result.stdout, result.stderr]).toString();
  assert.equal(result.exitCode, 0, `${command.join(' ')} failed:\n${output}`);
  return output;
}

async function checkBundledVsix(extensionDirectory: string) {
  const cli = join(consumer, 'node_modules/.bin/anana-vscode');
  const vsixPath = run([cli, 'path'], consumer).trim();
  assert.equal(vsixPath, join(extensionDirectory, 'artifacts', `anana-vscode-${version}.vsix`));
  await access(vsixPath);

  const entries = run(['unzip', '-Z1', vsixPath], consumer).trim().split(/\r?\n/);
  const manifest = JSON.parse(run(['unzip', '-p', vsixPath, 'extension/package.json'], consumer));
  assert.equal(`${manifest.publisher}.${manifest.name}`, 'knosh.anana-vscode');
  assert.equal(manifest.version, version);
  assert.equal(manifest.main, './dist/extension.cjs');
  assert.ok(manifest.contributes.grammars.some((grammar: { language: string; path: string }) =>
    grammar.language === 'ananascript' && grammar.path === './syntaxes/ananascript.tmLanguage.json'));
  for (const entry of [
    'extension/dist/extension.cjs',
    'extension/dist/server.cjs',
    'extension/syntaxes/ananascript.tmLanguage.json',
  ]) assert.ok(entries.includes(entry), `Installed npm package's VSIX is missing ${entry}`);

  await writeFile(join(evidence, 'vsix-contents.json'), JSON.stringify({
    path: relative(consumer, vsixPath),
    id: `${manifest.publisher}.${manifest.name}`,
    version: manifest.version,
    main: manifest.main,
    grammars: manifest.contributes.grammars,
    entries,
  }, null, 2));
}

async function initializeServer(label: string, command: string[]) {
  const [executable, ...args] = command;
  assert.ok(executable);
  const child = spawn(executable, args, { cwd: consumer, stdio: 'pipe' });
  const pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  let buffer = Buffer.alloc(0);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  function fail(error: Error) {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', code => fail(new Error(`${label} exited during a request (${code}): ${stderr}`)));
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      let headerEnd = buffer.indexOf('\r\n\r\n');
      while (headerEnd !== -1) {
        const header = buffer.subarray(0, headerEnd).toString();
        const length = /^Content-Length: (\d+)$/im.exec(header)?.[1];
        assert.ok(length, `Invalid LSP header: ${header}`);
        const end = headerEnd + 4 + Number(length);
        if (buffer.length < end) break;
        const message = JSON.parse(buffer.subarray(headerEnd + 4, end).toString());
        buffer = buffer.subarray(end);
        const request = pending.get(message.id);
        if (request) {
          pending.delete(message.id);
          if (message.error) request.reject(new Error(JSON.stringify(message.error)));
          else request.resolve(message.result);
        }
        headerEnd = buffer.indexOf('\r\n\r\n');
      }
    } catch (error) {
      fail(error as Error);
    }
  });

  function send(message: object) {
    const body = JSON.stringify(message);
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  function request(id: number, method: string, params: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  const timeout = setTimeout(() => {
    fail(new Error(`${label} did not complete its protocol handshake within 15 seconds: ${stderr}`));
    child.kill();
  }, 15_000);

  try {
    const result = await request(1, 'initialize', { processId: null, rootUri: null, capabilities: {} });
    assert.ok(result && typeof result === 'object' && 'capabilities' in result);
    const capabilities = result.capabilities;
    assert.ok(capabilities && typeof capabilities === 'object');
    assert.ok('textDocumentSync' in capabilities && capabilities.textDocumentSync, `${label} did not advertise document sync`);
    assert.ok('completionProvider' in capabilities && capabilities.completionProvider, `${label} did not advertise completions`);
    send({ jsonrpc: '2.0', method: 'initialized', params: {} });
    assert.equal(await request(2, 'shutdown', null), null);
    send({ jsonrpc: '2.0', method: 'exit' });
    await writeFile(join(evidence, `${label}.json`), JSON.stringify({ initialize: result, shutdown: null }, null, 2));
    return `${label}: Node initialize/shutdown passed`;
  } finally {
    clearTimeout(timeout);
    child.kill();
    await writeFile(join(evidence, `${label}.stderr.log`), stderr || '(no stderr)\n');
  }
}

try {
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'anana-consumer-check', private: true }));
  const tarballs = packages.map(pkg => resolve(root, `artifacts/knosh-anana-${pkg.id}-${version}.tgz`));
  const output = run(['npm', 'install', ...tarballs, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'], consumer);
  await writeFile(join(evidence, 'npm-install.log'), output);

  for (const pkg of packages) {
    const directory = join(consumer, 'node_modules/@knosh', `anana-${pkg.id}`);
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    assert.equal(manifest.name, `@knosh/anana-${pkg.id}`);
    assert.equal(manifest.version, version);
    if (pkg.id === 'vscode') {
      run(['node', '--check', resolve(directory, manifest.main)], consumer);
      await checkBundledVsix(directory);
    }
  }
  await checkCLIConsumers(consumer, packages, evidence);

  const servers: Promise<string>[] = [];
  if (packages.some(pkg => pkg.id === 'lsp')) {
    servers.push(initializeServer('installed-lsp', [join(consumer, 'node_modules/.bin/anana-lsp'), '--stdio']));
  }
  if (packages.some(pkg => pkg.id === 'vscode')) {
    servers.push(initializeServer('embedded-lsp', ['node', join(consumer, 'node_modules/@knosh/anana-vscode/dist/server.cjs'), '--stdio']));
  }
  const results = await Promise.allSettled(servers);
  const failures = results.filter(result => result.status === 'rejected');
  assert.equal(failures.length, 0, failures.map(result => String(result.reason)).join('\n'));
  const selected = packages.map(pkg => pkg.id);
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ version, packages: selected, results }, null, 2));
  console.log(`Installed and exercised ${selected.join(', ')} ${version} npm tarballs offline under Node.`);
} finally {
  await rm(consumer, { recursive: true, force: true });
}
