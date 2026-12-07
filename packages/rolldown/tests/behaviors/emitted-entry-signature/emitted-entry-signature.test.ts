import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { describe, expect, test } from 'vitest';
import { getOutputChunk } from '../../src/utils';

const cwd = import.meta.dirname;
const selection = path.join(cwd, 'selection.mjs');

function check(appFile: string, publicFile: string, mode: string) {
  execFileSync(process.execPath, [path.join(cwd, 'check.mjs'), appFile, publicFile, mode], {
    encoding: 'utf8',
  });
}

test('the unbundled selection entry exposes live aliases', () => {
  check(path.join(cwd, 'app.mjs'), selection, 'internal');
});

describe.each([
  { mode: 'internal', input: 'app.mjs' },
  { mode: 'public-only', input: 'store.mjs' },
])('emitted allow-extension entry ($mode)', ({ mode, input }) => {
  test.each(['es', 'cjs'] as const)('keeps its public aliases in %s', async (format) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rolldown-selection-'));
    let referenceId: string;
    let publicFile: string | undefined;
    try {
      await using bundle = await rolldown({
        cwd,
        input,
        plugins: [
          {
            name: 'publish-selection',
            buildStart() {
              referenceId = this.emitFile({
                type: 'chunk',
                id: './selection.mjs',
                preserveSignature: 'allow-extension',
              });
            },
            generateBundle() {
              publicFile = this.getFileName(referenceId);
            },
          },
        ],
      });
      const ext = format === 'es' ? 'mjs' : 'cjs';
      const chunks = getOutputChunk(
        await bundle.write({
          dir,
          format,
          entryFileNames: `[name]-[hash].${ext}`,
          chunkFileNames: `[name]-[hash].${ext}`,
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [{ name: 'views', test: /[\\/]selection\.mjs$/ }],
          },
        }),
      );
      const app = chunks.find((chunk) => path.basename(chunk.facadeModuleId ?? '') === input)!;
      const published = chunks.find((chunk) => chunk.fileName === publicFile);
      expect.soft(published, `getFileName() returned ${publicFile}`).toBeDefined();
      // Check the signature independently when getFileName() points to a missing file.
      const provider =
        published ??
        chunks.find((chunk) => path.basename(chunk.facadeModuleId ?? '') === 'selection.mjs') ??
        chunks.find((chunk) => chunk.moduleIds.some((id) => path.basename(id) === 'selection.mjs'));
      expect(provider).toBeDefined();
      check(path.join(dir, app.fileName), path.join(dir, provider!.fileName), mode);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function loadExternalStarNamespace(file: string): {
  left: unknown;
  right: unknown;
  hasThen: boolean;
} {
  const stdout = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.argv[1]).href);
console.log(JSON.stringify({
  left: mod.namespace.left,
  right: mod.namespace.right,
  hasThen: 'then' in mod.namespace,
}));`,
      file,
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

async function writeFiles(root: string, files: Record<string, string>) {
  await Promise.all(
    Object.entries(files).map(async ([rel, content]) => {
      const full = path.join(root, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }),
  );
}

describe('external star namespace aggregation', () => {
  test('keeps output.file builds to a single ESM chunk', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rolldown-ext-star-file-'));
    try {
      await writeFiles(dir, {
        'src/app.mjs': `import * as namespace from './segment.mjs';\nexport { namespace };\n`,
        'src/segment.mjs': `export * from 'left';\nexport * from 'right';\n`,
        'out/left.mjs': `export const left = 1;\n`,
        'out/right.mjs': `export const right = 2;\n`,
      });
      await using bundle = await rolldown({
        input: path.join(dir, 'src/app.mjs'),
        external: ['left', 'right'],
      });
      const outFile = path.join(dir, 'out/bundle.mjs');
      const chunks = getOutputChunk(
        await bundle.write({
          file: outFile,
          format: 'es',
          paths: { left: './left.mjs', right: './right.mjs' },
        }),
      );
      expect(chunks.map((chunk) => chunk.fileName)).toStrictEqual(['bundle.mjs']);
      expect(loadExternalStarNamespace(outFile)).toStrictEqual({
        left: 1,
        right: 2,
        hasThen: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('does not emit an external-star chunk under preserveModules', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rolldown-ext-star-preserve-'));
    try {
      await writeFiles(dir, {
        'src/app.mjs': `import * as namespace from './segment.mjs';\nexport { namespace };\n`,
        'src/segment.mjs': `export * from 'left';\nexport * from 'right';\n`,
        'out/left.mjs': `export const left = 1;\n`,
        'out/right.mjs': `export const right = 2;\n`,
      });
      await using bundle = await rolldown({
        input: path.join(dir, 'src/app.mjs'),
        external: ['left', 'right'],
      });
      const outDir = path.join(dir, 'out');
      const chunks = getOutputChunk(
        await bundle.write({
          dir: outDir,
          format: 'es',
          preserveModules: true,
          entryFileNames: '[name].mjs',
          paths: { left: './left.mjs', right: './right.mjs' },
        }),
      );
      expect(chunks.some((chunk) => chunk.fileName.includes('external-star'))).toBe(false);
      expect(loadExternalStarNamespace(path.join(outDir, 'app.mjs'))).toStrictEqual({
        left: 1,
        right: 2,
        hasThen: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(['output-paths', 'relative-external'] as const)(
    'rebases relative external targets across output directories (%s)',
    async (mode) => {
      const dir = await mkdtemp(path.join(tmpdir(), `rolldown-ext-star-${mode}-`));
      try {
        await writeFiles(dir, {
          'src/app.mjs': `import * as namespace from './seg-root.mjs';\nexport { namespace };\n`,
          'src/seg-root.mjs': `export * from 'left';\nexport * from 'right';\n`,
          'src/sub/nested.mjs': `import * as namespace from './seg-nested.mjs';\nexport { namespace };\n`,
          'src/sub/seg-nested.mjs': `export * from 'left';\nexport * from 'right';\n`,
          'out/left.mjs': `export const left = 'root-left';\nexport const then = 'left';\n`,
          'out/right.mjs': `export const right = 'root-right';\nexport const then = 'right';\n`,
          'out/sub/left.mjs': `export const left = 'sub-left';\nexport const then = 'left';\n`,
          'out/sub/right.mjs': `export const right = 'sub-right';\nexport const then = 'right';\n`,
        });
        const renderChunkImports: Array<{
          fileName: string;
          emitted: string[];
          imports: string[];
        }> = [];
        await using bundle = await rolldown({
          input: {
            app: path.join(dir, 'src/app.mjs'),
            'sub/nested': path.join(dir, 'src/sub/nested.mjs'),
          },
          external: mode === 'output-paths' ? ['left', 'right'] : undefined,
          plugins: [
            {
              name: 'observe-imports',
              renderChunk(code, chunk) {
                if (chunk.fileName.startsWith('chunks/external-star')) {
                  renderChunkImports.push({
                    fileName: chunk.fileName,
                    emitted: [...code.matchAll(/export \* from "([^"]+)"/g)].map((m) => m[1]),
                    imports: [...chunk.imports],
                  });
                }
              },
            },
            ...(mode === 'relative-external'
              ? [
                  {
                    name: 'relative-external',
                    resolveId(id: string) {
                      if (id === 'left' || id === 'right') {
                        return { id: `./${id}.mjs`, external: true };
                      }
                    },
                  },
                ]
              : []),
          ],
        });
        const outDir = path.join(dir, 'out');
        const chunks = getOutputChunk(
          await bundle.write({
            dir: outDir,
            format: 'es',
            entryFileNames: '[name].mjs',
            chunkFileNames: 'chunks/[name]-[hash].mjs',
            paths:
              mode === 'output-paths' ? { left: './left.mjs', right: './right.mjs' } : undefined,
          }),
        );
        const helpers = chunks.filter((chunk) => chunk.fileName.startsWith('chunks/external-star'));
        expect(helpers).toHaveLength(2);
        expect(renderChunkImports).toHaveLength(2);
        for (const observed of renderChunkImports) {
          expect(observed.imports).toStrictEqual(observed.emitted);
        }
        for (const helper of helpers) {
          expect(helper.imports).toHaveLength(2);
          for (const spec of helper.imports) {
            const target = fileURLToPath(
              new URL(spec, pathToFileURL(path.join(outDir, helper.fileName))),
            );
            expect(existsSync(target), `${helper.fileName} -> ${spec}`).toBe(true);
          }
        }
        expect(loadExternalStarNamespace(path.join(outDir, 'app.mjs'))).toStrictEqual({
          left: 'root-left',
          right: 'root-right',
          hasThen: false,
        });
        expect(loadExternalStarNamespace(path.join(outDir, 'sub/nested.mjs'))).toStrictEqual({
          left: 'sub-left',
          right: 'sub-right',
          hasThen: false,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test('preserves encoded URL dot segments when rebasing relative output.paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rolldown-ext-star-dot-'));
    try {
      await writeFiles(dir, {
        'src/app.mjs': `import * as namespace from './segment.mjs';\nexport { namespace };\n`,
        'src/segment.mjs': `export * from 'left';\nexport * from 'right';\n`,
        'out/left.mjs': `export const left = 1;\nexport const then = 'left';\n`,
        'out/entry/left.mjs': `export const left = 99;\nexport const then = 'decoy';\n`,
        'out/entry/right.mjs': `export const right = 2;\nexport const then = 'right';\n`,
      });
      await using bundle = await rolldown({
        input: path.join(dir, 'src/app.mjs'),
        external: ['left', 'right'],
      });
      const outDir = path.join(dir, 'out');
      const chunks = getOutputChunk(
        await bundle.write({
          dir: outDir,
          format: 'es',
          entryFileNames: 'entry/[name].mjs',
          chunkFileNames: 'chunks/[name]-[hash].mjs',
          paths: { left: './%2e/../left.mjs', right: './right.mjs' },
        }),
      );
      const helper = chunks.find((chunk) => chunk.fileName.startsWith('chunks/external-star'))!;
      expect(helper).toBeDefined();
      expect(
        helper.imports.map((spec) =>
          fileURLToPath(new URL(spec, pathToFileURL(path.join(outDir, helper.fileName)))),
        ),
      ).toStrictEqual([path.join(outDir, 'left.mjs'), path.join(outDir, 'entry/right.mjs')]);
      expect(loadExternalStarNamespace(path.join(outDir, 'entry/app.mjs'))).toStrictEqual({
        left: 1,
        right: 2,
        hasThen: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('shares a single external-star helper for absolute output.paths mappings', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rolldown-ext-star-abs-'));
    try {
      await writeFiles(dir, {
        'ext/left.mjs': `export const left = 1;\nexport const then = 'left';\n`,
        'ext/right.mjs': `export const right = 2;\nexport const then = 'right';\n`,
        'src/app-0.mjs': `import * as namespace from './seg-0.mjs';\nexport { namespace };\n`,
        'src/seg-0.mjs': `export * from 'left';\nexport * from 'right';\n`,
        'src/app-1.mjs': `import * as namespace from './seg-1.mjs';\nexport { namespace };\n`,
        'src/seg-1.mjs': `export * from 'left';\nexport * from 'right';\n`,
        'src/app-2.mjs': `import * as namespace from './seg-2.mjs';\nexport { namespace };\n`,
        'src/seg-2.mjs': `export * from 'left';\nexport * from 'right';\n`,
      });
      await using bundle = await rolldown({
        input: {
          'app-0': path.join(dir, 'src/app-0.mjs'),
          'app-1': path.join(dir, 'src/app-1.mjs'),
          'app-2': path.join(dir, 'src/app-2.mjs'),
        },
        external: ['left', 'right'],
      });
      const outDir = path.join(dir, 'out');
      const chunks = getOutputChunk(
        await bundle.write({
          dir: outDir,
          format: 'es',
          entryFileNames: '[name].mjs',
          chunkFileNames: 'chunks/[name]-[hash].mjs',
          paths: {
            left: pathToFileURL(path.join(dir, 'ext/left.mjs')).href,
            right: pathToFileURL(path.join(dir, 'ext/right.mjs')).href,
          },
        }),
      );
      expect(
        chunks.filter((chunk) => chunk.fileName.startsWith('chunks/external-star')),
      ).toHaveLength(1);
      expect(loadExternalStarNamespace(path.join(outDir, 'app-0.mjs'))).toStrictEqual({
        left: 1,
        right: 2,
        hasThen: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('finalizes hashes in rebased external import metadata when entry directory uses [hash]', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rolldown-ext-star-hash-dir-'));
    try {
      await writeFiles(dir, {
        'src/app.mjs': `import * as namespace from './segment.mjs';\nexport { namespace };\n`,
        'src/segment.mjs': `export * from 'left';\nexport * from 'right';\n`,
      });
      const generateBundleObserved: Array<{
        fileName: string;
        emitted: string[];
        imports: string[];
      }> = [];
      await using bundle = await rolldown({
        input: path.join(dir, 'src/app.mjs'),
        external: ['left', 'right'],
        plugins: [
          {
            name: 'observe-generate-bundle',
            generateBundle(_options, outputBundle) {
              for (const item of Object.values(outputBundle)) {
                if (item.type === 'chunk' && item.fileName.startsWith('chunks/external-star')) {
                  generateBundleObserved.push({
                    fileName: item.fileName,
                    emitted: [...item.code.matchAll(/export \* from "([^"]+)"/g)].map((m) => m[1]),
                    imports: [...item.imports],
                  });
                }
              }
            },
          },
        ],
      });
      const outDir = path.join(dir, 'out');
      const chunks = getOutputChunk(
        await bundle.write({
          dir: outDir,
          format: 'es',
          entryFileNames: 'entries/[hash]/[name].mjs',
          chunkFileNames: 'chunks/[name]-[hash].mjs',
          paths: { left: './left.mjs', right: './right.mjs' },
        }),
      );
      const entry = chunks.find((chunk) => chunk.isEntry)!;
      const helper = chunks.find((chunk) => chunk.fileName.startsWith('chunks/external-star'))!;
      expect(entry).toBeDefined();
      expect(helper).toBeDefined();
      const entryDir = path.dirname(path.join(outDir, entry.fileName));
      await writeFiles(entryDir, {
        'left.mjs': `export const left = 1;\nexport const then = 'left';\n`,
        'right.mjs': `export const right = 2;\nexport const then = 'right';\n`,
      });
      expect(generateBundleObserved).toHaveLength(1);
      expect(generateBundleObserved[0].imports).toStrictEqual(generateBundleObserved[0].emitted);
      expect(helper.imports).toStrictEqual(generateBundleObserved[0].emitted);
      expect(helper.imports.some((spec) => spec.includes('!~{'))).toBe(false);
      for (const spec of helper.imports) {
        const target = fileURLToPath(
          new URL(spec, pathToFileURL(path.join(outDir, helper.fileName))),
        );
        expect(existsSync(target), `${helper.fileName} -> ${spec}`).toBe(true);
      }
      expect(loadExternalStarNamespace(path.join(outDir, entry.fileName))).toStrictEqual({
        left: 1,
        right: 2,
        hasThen: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
