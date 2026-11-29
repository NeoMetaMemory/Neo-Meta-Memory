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

function files(dir, pattern = /\.(?:[cm]?[jt]sx?)$/) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (ignored.has(entry.name)) return [];
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(filename, pattern);
    return pattern.test(entry.name) ? [filename] : [];
  });
}
function contains(dir, filename) {
  const relative = path.relative(dir, filename);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function workspaceTarget(specifier, filename) {
  if (specifier.startsWith('file:') || specifier.startsWith('.') || path.isAbsolute(specifier)) {
    const destination = specifier.startsWith('file:') ? fileURLToPath(specifier) : path.resolve(path.dirname(filename), specifier);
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
  // TypeScript resolves the entire extends chain, including package-based configs.
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(filename), undefined, filename);
  const errors = parsed.errors.filter(error => error.code !== 18002 && error.code !== 18003);
  if (errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => root, getNewLine: () => '\n',
  }));
  return parsed.options;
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

function imports(filename, pkg, violations) {
  // Resolve lexical bindings without loading the project's dependencies.
  const program = ts.createProgram([filename], {
    allowJs: true, noLib: true, noResolve: true, types: [],
  });
  const source = program.getSourceFile(filename);
  const checker = program.getTypeChecker();
  const specifiers = [];
  function add(node) {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  }
  function declaration(node) {
    return ts.isIdentifier(node) ? checker.getSymbolAtLocation(node)?.valueDeclaration ??
      checker.getSymbolAtLocation(node)?.declarations?.[0] : undefined;
  }
  function initializer(node) {
    const declared = declaration(node);
    return declared && ts.isVariableDeclaration(declared) &&
      (declared.parent.flags & ts.NodeFlags.Const) ? declared.initializer : undefined;
  }
  function moduleImport(node, seen = new Set()) {
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (ts.isCallExpression(node)) {
      return loader(node.expression) && ['module', 'node:module'].includes(node.arguments[0]?.text);
    }
    const declared = declaration(node);
    if (declared && ts.isNamespaceImport(declared)) {
      return ['module', 'node:module'].includes(declared.parent.parent.moduleSpecifier.text);
    }
    if (declared && ts.isImportClause(declared)) {
      return ['module', 'node:module'].includes(declared.parent.moduleSpecifier.text);
    }
    return moduleImport(initializer(node), seen);
  }
  function createRequire(node, seen = new Set()) {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'createRequire') {
      return moduleImport(node.expression);
    }
    if (!ts.isIdentifier(node)) return false;
    const declared = declaration(node);
    if (declared && ts.isImportSpecifier(declared)) {
      return (declared.propertyName ?? declared.name).text === 'createRequire' &&
        ['module', 'node:module'].includes(declared.parent.parent.parent.moduleSpecifier.text);
    }
    if (declared && ts.isBindingElement(declared) && ts.isObjectBindingPattern(declared.parent)) {
      const variable = declared.parent.parent;
      return (declared.propertyName ?? declared.name).getText() === 'createRequire' &&
        ts.isVariableDeclaration(variable) && moduleImport(variable.initializer);
    }
    const init = initializer(node);
    return init ? createRequire(init, seen) : false;
  }
  function loader(node, seen = new Set()) {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isCallExpression(node)) return createRequire(node.expression);
    if (!ts.isIdentifier(node)) return false;
    if (node.text === 'require' && !declaration(node)) return true;
    const init = initializer(node);
    return init ? loader(init, seen) : false;
  }
  function staticString(node, seen = new Set()) {
    if (!node || seen.has(node)) return undefined;
    const next = new Set(seen).add(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return staticString(node.expression, next);
    if (ts.isIdentifier(node)) return staticString(initializer(node), next);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticString(node.left, next);
      const right = staticString(node.right, next);
      return left !== undefined && right !== undefined ? left + right : undefined;
    }
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) {
        const part = staticString(span.expression, next);
        if (part === undefined) return undefined;
        value += part + span.literal.text;
      }
      return value;
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || loader(node.expression))) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) add(argument);
      else {
        const target = staticString(argument);
        if (target === undefined || !/^\.\.?[/\\]/.test(target) ||
          !contains(pkg.dir, path.resolve(path.dirname(filename), target))) {
          violations.push(`${path.relative(root, filename)} has a non-literal import() or require() argument`);
        } else specifiers.push(target);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

function importTargets(value) {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(importTargets);
  return [];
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
  const manifestPath = path.join(pkg.dir, 'package.json');
  for (const target of importTargets(pkg.manifest.imports)) {
    check(workspaceTarget(target, manifestPath) ?? dependencyTarget(target, manifestPath), manifestPath);
  }
  const rootConfigs = readdirSync(root).filter(name => /^tsconfig(?:\..+)?\.json$/.test(name))
    .map(name => path.join(root, name));
  const configs = [...rootConfigs, ...files(pkg.dir, /^tsconfig(?:\..+)?\.json$/)].map(config => {
    const options = configOptions(config);
    const base = options.baseUrl ?? options.pathsBasePath ?? path.dirname(config);
    for (const targets of Object.values(contains(pkg.dir, config) ? options.paths ?? {} : {})) {
      for (const target of targets) {
        for (const dependency of aliasTargets(target, base)) check(dependency, config);
      }
    }
    return { config, options, base };
  });
  for (const filename of files(pkg.dir)) {
    // Check every applicable config, including nested project configs and inherited aliases.
    const applicable = configs.filter(({ config }) => contains(path.dirname(config), filename));
    const specifiers = imports(filename, pkg, violations);
    for (const specifier of specifiers) {
      check(workspaceTarget(specifier, filename), filename);
    }
    for (const { options, base } of applicable.length ? applicable : [{ options: {}, base: pkg.dir }]) {
      for (const specifier of specifiers) {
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
}
if (violations.length) {
  console.error(violations.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Dependency boundaries validated: ${packages.length} workspace packages`);
}
