import { commands, window, workspace, type ExtensionContext, type FileSystemWatcher } from 'vscode';
import {
  LanguageClient,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions,
} from 'vscode-languageclient/node';

export const languageId = 'ananascript';

let client: LanguageClient | undefined;

function createClient(context: ExtensionContext, watchers: FileSystemWatcher[]): LanguageClient {
  const module = context.asAbsolutePath('dist/server.cjs');
  const serverOptions: ServerOptions = {
    run: { module, transport: TransportKind.ipc },
    debug: {
      module,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6010'] },
    },
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: languageId },
      { scheme: 'untitled', language: languageId },
    ],
    synchronize: { fileEvents: watchers },
    middleware: {
      provideDocumentFormattingEdits(document, options, token, next) {
        const blankLineBeforeMarkup = workspace.getConfiguration('ananascript.format', document)
          .get<boolean>('blankLineBeforeMarkup', false);
        return next(document, { ...options, blankLineBeforeMarkup }, token);
      },
    },
  };
  return new LanguageClient(languageId, 'AnanaScript Language Server', serverOptions, clientOptions);
}

async function start(context: ExtensionContext, watchers: FileSystemWatcher[]) {
  client = createClient(context, watchers);
  try {
    await client.start();
  } catch (error) {
    // A client whose start failed can be neither stopped nor restarted; drop it so
    // the restart command creates a fresh one and deactivate has nothing to stop.
    client = undefined;
    const message = error instanceof Error ? error.message : String(error);
    void window.showErrorMessage(`AnanaScript language server failed to start: ${message}`);
  }
}

export async function activate(context: ExtensionContext) {
  const watchers = ['**/*.ana', '**/manifest.json'].map((glob) =>
    workspace.createFileSystemWatcher(glob),
  );
  context.subscriptions.push(
    ...watchers,
    commands.registerCommand('ananascript.restartServer', async () => {
      if (!client) return start(context, watchers);
      await client.restart();
    }),
  );
  await start(context, watchers);
}

export function deactivate() {
  return client?.stop();
}
