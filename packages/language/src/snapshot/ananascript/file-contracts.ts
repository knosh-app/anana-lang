import { sceneCatalogueVersion } from './catalogue-version';
import type { HostContract, HostParameter, ScriptType } from './types';

/** Decoded-byte quotas are separate from persisted Scene state and page attachments. */
export const privateFileLimits = Object.freeze({
  fileBytes: 64 * 1024,
  installationBytes: 8 * 1024 * 1024,
  filesPerInstallation: 256,
  pathChars: 240,
});

export type PrivateFileAction = 'read_file' | 'write_file' | 'list_files' | 'remove_file';

export const privateFileTypes: Record<string, ScriptType> = {
  FileInfo: {
    name: 'FileInfo',
    fields: {
      path: { name: 'Text' },
      size: { name: 'Number' },
      updated_at: { name: 'Text' },
    },
  },
};

const path: HostParameter = { name: 'path', type: { name: 'Text' } };
const encoding: HostParameter = {
  name: 'encoding',
  type: {
    name: 'Union',
    args: [
      { name: 'Literal', literal: 'utf8' },
      { name: 'Literal', literal: 'base64' },
    ],
  },
  optional: true,
  completionChoices: ['utf8', 'base64'],
  description: 'Defaults to utf8. Base64 uses canonical padding; UTF-8 reads reject invalid bytes.',
};

function fileAction(
  name: PrivateFileAction,
  parameters: HostParameter[],
  output: ScriptType,
  mode: 'read' | 'write',
  description: string,
): HostContract {
  const retry = mode === 'read' ? 'safe' : 'idempotent';
  return {
    name,
    parameters,
    output,
    effects: [mode],
    capabilities: [`files:${mode}`],
    failures: ['ActionFailure'],
    cost: 100,
    retry,
    description,
    since: sceneCatalogueVersion,
  };
}

/** Private data is never part of the executable package or the import resolver. */
export const privateFileCatalogue: readonly HostContract[] = [
  fileAction(
    'read_file',
    [path, encoding],
    { name: 'Text' },
    'read',
    `Read one installed extension's private file as UTF-8 or base64. Files contain at most ${privateFileLimits.fileBytes} decoded bytes. Missing files fail with NotFound.`,
  ),
  fileAction(
    'write_file',
    [path, { name: 'data', type: { name: 'Text' } }, encoding],
    { name: 'Unit' },
    'write',
    `Create or replace a private file, including an empty file. Maximum ${privateFileLimits.fileBytes} decoded bytes per file, ${privateFileLimits.installationBytes} bytes and ${privateFileLimits.filesPerInstallation} files per installation. Relative NFC paths have at most ${privateFileLimits.pathChars} characters; absolute paths, empty/dot/traversal segments, controls and backslashes are invalid. Files persist across extension updates.`,
  ),
  fileAction(
    'list_files',
    [{ name: 'prefix', type: { name: 'Text' }, optional: true }],
    { name: 'List', args: [{ name: 'FileInfo' }] },
    'read',
    'List private files in path order. An omitted or empty prefix lists all files; a prefix matches the exact path and its slash-delimited descendants. One trailing slash is optional. Size is decoded bytes and updated_at is an ISO timestamp.',
  ),
  fileAction(
    'remove_file',
    [path],
    { name: 'Unit' },
    'write',
    'Remove a private file by exact path. Removing a missing file succeeds.',
  ),
];
