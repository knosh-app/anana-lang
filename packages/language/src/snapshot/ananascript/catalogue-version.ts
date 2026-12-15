export const sceneCatalogueVersion = '2.0.0';
export const nativeApiCatalogueVersion = '1.1.0';
export const baseSceneCatalogueVersion = '2.0.0';

function versionParts(value: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return;
  const parts = match.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) return;
  return parts;
}

function compare(left: number[], right: number[]): number {
  for (let index = 0; index < 3; index++) {
    const difference = left[index]! - right[index]!;
    if (difference) return difference;
  }
  return 0;
}

/** Pin the newest common catalogue, without upgrading the requesting renderer. */
export function negotiateSceneCatalogue(
  client: string,
  minimum: string = baseSceneCatalogueVersion,
  server: string = sceneCatalogueVersion,
): string | undefined {
  const clientParts = versionParts(client);
  const serverParts = versionParts(server);
  const required = versionParts(minimum);
  if (!clientParts || !serverParts || !required) return;
  if (clientParts[0] !== serverParts[0] || required[0] !== serverParts[0]) return;
  let selected = client;
  let selectedParts = clientParts;
  if (compare(serverParts, clientParts) < 0) {
    selected = server;
    selectedParts = serverParts;
  }
  if (compare(selectedParts, required) < 0) return;
  return selected;
}
