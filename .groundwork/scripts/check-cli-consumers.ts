import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { PublicPackage } from '../../scripts/public-packages';

export async function checkCLIConsumers(consumer: string, packages: readonly PublicPackage[], evidence: string) {
  const selected = new Set(packages.map(pkg => pkg.id));
  if (!selected.has('lint') && !selected.has('fmt')) return;
  const fixture = join(consumer, 'cli-fixtures');
  const transcript: object[] = [];

  function invoke(tool: 'lint' | 'fmt', args: string[], cwd: string, expectedExit: number, input?: string) {
    const command = join(consumer, 'node_modules/.bin', `anana-${tool}`);
    const result = spawnSync(command, args, { cwd, input, encoding: 'utf8', timeout: 15_000 });
    transcript.push({ tool, args, cwd: relative(consumer, cwd), input, exitCode: result.status, stdout: result.stdout, stderr: result.stderr });
    if (result.error) throw new Error(`Could not run installed anana-${tool}`, { cause: result.error });
    assert.equal(result.status, expectedExit, `anana-${tool} ${args.join(' ')}:\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  }

  async function source(directory: string, text: string) {
    const path = join(fixture, directory);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'anana.config.json'), '{}');
    await writeFile(join(path, 'main.ana'), text);
    return path;
  }

  try {
    if (selected.has('lint')) {
      const clean = await source('clean', 'let value = 1\nvalue\n');
      JSON.parse(invoke('lint', ['--json'], clean, 0));

      const invalid = await source('invalid', 'let value = missing_value\n');
      const errors = JSON.parse(invoke('lint', ['main.ana', '--json'], invalid, 1));
      assert.match(JSON.stringify(errors), /missing_value/);

      const warning = await source('warning', `let fs = @import("std.fs")
let ui = @import("core.ui")
scene Example {
  on mount { fs.writeFile("notice.txt", "hello") }
  view { <ui.Panel title="Example" /> }
}
`);
      const warnings = JSON.parse(invoke('lint', ['main.ana', '--json'], warning, 0));
      assert.match(JSON.stringify(warnings), /writes data when it opens/);
      JSON.parse(invoke('lint', ['main.ana', '--json', '--max-warnings', '0'], warning, 1));

      const configured = join(fixture, 'configured');
      await mkdir(join(configured, 'src'), { recursive: true });
      await writeFile(join(configured, 'anana.config.json'), JSON.stringify({
        include: ['src/**/*.ana'], ignore: ['**/ignored.ana'], lint: { maxWarnings: 0 },
      }));
      await writeFile(join(configured, 'src/main.ana'), 'let value = 1\nvalue\n');
      await writeFile(join(configured, 'src/ignored.ana'), 'let value = ignored_missing\n');
      JSON.parse(invoke('lint', ['--json'], configured, 0));

      await writeFile(join(clean, 'broken.config.json'), '{');
      invoke('lint', ['--config', 'broken.config.json'], clean, 2);
    }

    if (selected.has('fmt')) {
      const unformatted = 'let x=1\nx+2';
      const expected = 'let x = 1\n\nx + 2\n';
      const directory = await source('format', unformatted);
      const path = join(directory, 'main.ana');
      invoke('fmt', ['main.ana'], directory, 1);
      assert.equal(await readFile(path, 'utf8'), unformatted, 'Default format check must preserve the input file');
      invoke('fmt', ['--write', 'main.ana'], directory, 0);
      assert.equal(await readFile(path, 'utf8'), expected);
      invoke('fmt', ['--check', 'main.ana'], directory, 0);

      const formatted = invoke('fmt', ['--stdin', '--stdin-filepath', 'main.ana'], directory, 1, unformatted);
      assert.equal(formatted, expected);
      invoke('fmt', ['--stdin', '--stdin-filepath', 'main.ana'], directory, 0, formatted);
      if (selected.has('lint')) {
        JSON.parse(invoke('lint', ['--stdin', '--stdin-filepath', 'main.ana', '--json'], directory, 0, formatted));
      }
    }
  } finally {
    await writeFile(join(evidence, 'cli-journey.json'), JSON.stringify(transcript, null, 2));
  }
}
