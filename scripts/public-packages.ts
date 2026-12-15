export const publicPackages = [
  { id: 'lsp', entry: 'server' },
  { id: 'vscode', entry: 'extension' },
  { id: 'lint', entry: 'cli' },
  { id: 'fmt', entry: 'cli' },
] as const;

export type PublicPackage = (typeof publicPackages)[number];

export function selectPublicPackages(names: string[]): readonly PublicPackage[] {
  if (names.length === 0 || (names.length === 1 && names[0] === 'all')) return publicPackages;
  const unknown = names.filter(name => !publicPackages.some(pkg => pkg.id === name));
  if (unknown.length) throw new Error(`Unknown package selection: ${unknown.join(', ')}. Use lsp, vscode, lint, fmt, or all.`);
  return publicPackages.filter(pkg => names.includes(pkg.id));
}
