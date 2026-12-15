import { parseArgs, type ParseArgsConfig } from 'node:util';

export type Command = 'lint' | 'fmt';
export interface Arguments {
  paths: string[];
  help: boolean;
  version: boolean;
  stdin: boolean;
  stdinFilepath?: string;
  config?: string;
  json: boolean;
  write: boolean;
  maxWarnings?: number;
  useTabs?: boolean;
  tabWidth?: number;
}

export function nonnegativeInteger(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('--max-warnings must be a nonnegative safe integer.');
  }
  return Number(value);
}

export function argumentsFor(command: Command, args: string[]): Arguments {
  const options: ParseArgsConfig['options'] = {
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
    config: { type: 'string' },
    stdin: { type: 'boolean' },
    'stdin-filepath': { type: 'string' },
  };
  if (command === 'lint') {
    options.json = { type: 'boolean' };
    options['max-warnings'] = { type: 'string' };
  } else {
    options.check = { type: 'boolean' };
    options.write = { type: 'boolean' };
    options['use-tabs'] = { type: 'boolean' };
    options['use-spaces'] = { type: 'boolean' };
    options['tab-width'] = { type: 'string' };
  }
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (values.stdin && positionals.length) throw new Error('Use --stdin without file or directory arguments.');
  if (values['stdin-filepath'] !== undefined && !values.stdin) throw new Error('--stdin-filepath requires --stdin.');
  if (values.check && values.write) throw new Error('Choose either --check or --write.');
  if (values['use-tabs'] && values['use-spaces']) throw new Error('Choose either --use-tabs or --use-spaces.');
  if (values.stdin && values.write) throw new Error('--stdin writes formatted text to stdout; omit --write.');
  for (const name of ['config', 'stdin-filepath']) {
    if (values[name] === '') throw new Error(`--${name} needs a nonempty path.`);
  }
  let maxWarnings: number | undefined;
  if (typeof values['max-warnings'] === 'string') maxWarnings = nonnegativeInteger(values['max-warnings']);
  let useTabs: boolean | undefined;
  if (values['use-tabs']) useTabs = true;
  else if (values['use-spaces']) useTabs = false;
  let tabWidth: number | undefined;
  if (typeof values['tab-width'] === 'string') {
    tabWidth = Number(values['tab-width']);
    if (!/^\d+$/.test(values['tab-width']) || !Number.isSafeInteger(tabWidth) || tabWidth < 1) {
      throw new Error('--tab-width must be a positive safe integer.');
    }
  }
  return {
    paths: positionals,
    help: values.help === true,
    version: values.version === true,
    stdin: values.stdin === true,
    stdinFilepath: values['stdin-filepath'] as string | undefined,
    config: values.config as string | undefined,
    json: values.json === true,
    write: values.write === true,
    maxWarnings,
    useTabs,
    tabWidth,
  };
}

export function helpFor(command: Command): string {
  let usage = 'anana-lint [paths...] [--json] [--max-warnings N]';
  let mode = 'Report compiler syntax, type, and effect diagnostics. Never execute scripts.';
  let formatting = '';
  if (command === 'fmt') {
    usage = 'anana-fmt [paths...] [--check | --write]';
    mode = 'Check formatting by default. Use --write to update selected files.';
    formatting = `  --use-tabs            Indent with tabs (overrides config)
  --use-spaces          Indent with spaces (overrides config)
  --tab-width N         Set indentation width (overrides config)
                        Defaults: spaces, width 2. Choose tabs or spaces, not both.
`;
  }
  return `${usage}

${mode}
Paths are files, directories, or quoted globs. Default: current directory.
Only AnanaScript .ana files are supported.

${formatting}  --config PATH         Use a JSON config instead of upward discovery
  --stdin               Read source from stdin explicitly
  --stdin-filepath PATH  Set stdin's .ana file label and import context
  --help, -h            Show this help
  --version, -v         Show the package version

Config: anana.config.json; include, ignore, lint.maxWarnings,
        format.useTabs, and format.tabWidth.
Exit: 0 success, 1 diagnostics/check differences, 2 usage/config/I/O failure.
`;
}
