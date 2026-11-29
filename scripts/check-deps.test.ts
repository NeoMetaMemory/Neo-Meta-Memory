import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const fixtureDir = fileURLToPath(new URL('./fixtures/dependency-boundaries/', import.meta.url));
const checker = fileURLToPath(new URL('./check-deps.mjs', import.meta.url));

describe('dependency boundary fixtures', () => {
  for (const name of readdirSync(fixtureDir).filter(name => name.endsWith('.json'))) {
    it('checks ' + name, () => {
      const fixture = JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
      const root = mkdtempSync(join(tmpdir(), 'nmm-deps-'));
      try {
        for (const pkg of ['source', 'target', 'contracts']) {
          const dir = join(root, 'packages', pkg);
          mkdirSync(join(dir, 'src'), { recursive: true });
          writeFileSync(join(dir, 'package.json'), JSON.stringify({
            name: '@nmm/' + pkg, version: '1.0.0',
            ...(pkg === 'source' ? { dependencies: fixture.dependencies ?? {}, imports: fixture.imports } : {}),
          }));
          const target = join(root, 'packages', 'target', 'src', 'index.ts');
          const source = (fixture.source ?? 'export {};')
            .replaceAll('__TARGET_URL__', pathToFileURL(target).href)
            .replaceAll('__TARGET_PATH__', target.replaceAll('\\', '/'));
          writeFileSync(join(dir, 'src', 'index.ts'), pkg === 'source' ? source : 'export const value = 1;');
        }
        if (fixture.tsconfig) writeFileSync(join(root, 'packages', 'source', 'tsconfig.json'), JSON.stringify(fixture.tsconfig));
        if (fixture.rootConfig) writeFileSync(join(root, 'tsconfig.base.json'), JSON.stringify(fixture.rootConfig));
        for (const [name, contents] of Object.entries(fixture.configs ?? {})) {
          const filename = join(root, name);
          mkdirSync(dirname(filename), { recursive: true });
          writeFileSync(filename, JSON.stringify(contents));
        }
        const result = spawnSync(process.execPath, [checker, '--root', root], { encoding: 'utf8' });
        expect(result.error).toBeUndefined();
        if (fixture.allowed) {
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain('Dependency boundaries validated');
        } else {
          expect(result.status, result.stderr).toBe(1);
          expect(result.stderr).toContain(fixture.error ?? 'imports @nmm/target; only @nmm/contracts is allowed');
          if (name.startsWith('dynamic-import')) expect(result.stderr).toContain('index.ts');
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
