import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = process.argv[2] === '--root' && process.argv[3] ? path.resolve(process.argv[3]) : fileURLToPath(new URL('../', import.meta.url));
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
function dependencyTarget(specifier, filename) {
  if (specifier.startsWith('file:') || specifier.startsWith('link:')) {
    const target = specifier.slice(specifier.indexOf(':') + 1);
    const destination = specifier.startsWith('file://')
      ? fileURLToPath(specifier) : path.resolve(path.dirname(filename), target);
    return packages.find(pkg => contains(pkg.dir, destination));
  }
  if (specifier.startsWith('workspace:') || specifier.startsWith('npm:')) {
    const target = specifier.slice(specifier.indexOf(':') + 1);
    return packages.find(pkg => target === pkg.manifest.name || target.startsWith(pkg.manifest.name + '@'))
      ?? workspaceTarget(target, filename);
  }
}

function configOptions(filename) {
  const config = ts.readConfigFile(filename, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  return ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(filename), undefined, filename).options;
}

function aliasTargets(target, base) {
  const absolute = path.resolve(base, target);
  const direct = packages.find(pkg => contains(pkg.dir, absolute));
  if (direct) return [direct];
  const star = absolute.indexOf('*');
  if (star === -1) return [];
  const prefix = absolute.slice(0, star);
  const suffix = absolute.slice(star + 1);
  // A wildcard can select a package directory, or a file within it.
  return packages.filter(pkg => {
    if (!pkg.dir.startsWith(prefix)) return false;
    const capture = pkg.dir.slice(prefix.length);
    return contains(pkg.dir, prefix + capture + suffix) ||
      (suffix && pkg.dir.endsWith(suffix) && pkg.dir.length >= prefix.length + suffix.length);
  });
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
      if (typeof version === 'string') {
        const source = path.join(pkg.dir, 'package.json');
        check(dependencyTarget(version, source), source);
      }
    }
  }
  const config = path.join(pkg.dir, 'tsconfig.json');
  const options = existsSync(config) ? configOptions(config) : {};
  const base = options.baseUrl ?? options.pathsBasePath ?? pkg.dir;
  for (const targets of Object.values(options.paths ?? {})) {
    for (const target of targets) {
      for (const dependency of aliasTargets(target, base)) check(dependency, config);
    }
  }
  for (const filename of files(pkg.dir)) {
    for (const specifier of imports(filename)) {
      check(workspaceTarget(specifier, filename), filename);
      for (const [alias, targets] of Object.entries(options.paths ?? {})) {
        const star = alias.indexOf('*');
        const prefix = star === -1 ? alias : alias.slice(0, star);
        const suffix = star === -1 ? '' : alias.slice(star + 1);
        if (star === -1 ? specifier !== alias :
          !specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) continue;
        const capture = star === -1 ? '' : specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const target of targets) {
          for (const dependency of aliasTargets(target.replace('*', capture), base)) check(dependency, filename);
        }
      }
      const resolved = ts.resolveModuleName(specifier, filename, options, ts.sys).resolvedModule?.resolvedFileName;
      if (resolved) check(packages.find(other => contains(other.dir, resolved)), filename);
    }
  }
}
if (violations.length) {
  console.error(violations.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Dependency boundaries validated: ${packages.length} workspace packages`);
}
