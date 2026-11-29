import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const ignored = new Set(['node_modules', 'dist', 'coverage', '.git']);
const packages = [];
for (const group of ['packages', 'apps']) {
  const groupDir = path.join(root, group);
  if (!existsSync(groupDir)) continue;
  for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(groupDir, entry.name);
    const manifestPath = path.join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      packages.push({ group, dir, manifest });
    }
  }
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (ignored.has(entry.name)) return [];
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(filename);
    return /\.(?:[cm]?[jt]sx?)$/.test(entry.name) ? [filename] : [];
  });
}
function contains(dir, filename) {
  const relative = path.relative(dir, filename);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function workspaceTarget(specifier, filename) {
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    const destination = path.resolve(path.dirname(filename), specifier);
    return packages.find(pkg => contains(pkg.dir, destination));
  }
  return packages.find(pkg => specifier === pkg.manifest.name || specifier.startsWith(pkg.manifest.name + '/'));
}
function imports(filename) {
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  const specifiers = [];
  function add(node) {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

const violations = [];
for (const pkg of packages) {
  if (pkg.group === 'apps' || pkg.manifest.name === '@nmm/host') continue;
  function check(target, source) {
    if (target && target !== pkg && target.manifest.name !== '@nmm/contracts') {
      violations.push(`${path.relative(root, source)} imports ${target.manifest.name}; only @nmm/contracts is allowed`);
    }
  }
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(pkg.manifest[field] ?? {})) {
      check(workspaceTarget(name, path.join(pkg.dir, 'package.json')), path.join(pkg.dir, 'package.json'));
      if (typeof version === 'string' && version.startsWith('workspace:')) {
        const alias = version.slice('workspace:'.length);
        const target = packages.find(other => alias.startsWith(other.manifest.name + '@'));
        check(target ?? workspaceTarget(alias, path.join(pkg.dir, 'package.json')), path.join(pkg.dir, 'package.json'));
      }
    }
  }
  for (const filename of files(pkg.dir)) {
    for (const specifier of imports(filename)) check(workspaceTarget(specifier, filename), filename);
  }
}
if (violations.length) {
  console.error(violations.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Dependency boundaries validated: ${packages.length} workspace packages`);
}
