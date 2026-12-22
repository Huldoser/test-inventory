import type { RunsWith } from './config-dependencies.ts';
import { DependencyGraph, fileDependencies, type Place, type SnapshotFiles } from './dependency-hash.ts';
import { fileDiagnostic, toDiagnostic } from './diagnostics.ts';
import { extract, initializesLocalModule, noHooks, type Frame, type HelperWaits, type PendingTest } from './extract.ts';
import { importsFrom, parseModule } from './frameworks/bindings.ts';
import { shortHash } from './hash.ts';
import { ExportedValues } from './imported-values.ts';
import { atLeast, problem, type FileContext } from './frameworks/common.ts';
import { PlaywrightAdapter } from './frameworks/playwright.ts';
import { VitestAdapter } from './frameworks/vitest.ts';
import { concurrencyRules } from './vitest-concurrency.ts';
import { JestAdapter } from './frameworks/jest.ts';
import { MochaAdapter, type MochaInterface } from './frameworks/mocha.ts';
import { BunAdapter } from './frameworks/bun.ts';
import { CypressAdapter } from './frameworks/cypress.ts';
import { NodeAdapter } from './frameworks/node.ts';
import {
  WebdriverIOJasmineAdapter,
  WebdriverIOMochaAdapter,
  type WebdriverIOFramework,
} from './frameworks/webdriverio.ts';
import { JasmineAdapter } from './frameworks/jasmine.ts';
import type { Adapter, ModuleReader, ModuleSource } from './model.ts';
import { parseFile, type ParsedFile } from './parse.ts';
import { buildRecords, fileRecord, type CommentsMode, type FileConfig, type FileRecords } from './records.ts';
import { snippet } from './source.ts';
import type { Diagnostic, Framework } from './types.ts';
import { Values } from './values.ts';

export interface FileSettings {
  framework: Framework;
  /** `[major, minor]` of the framework version; null applies the newest rules. */
  version: [number, number] | null;
  patch?: number;
  comments: CommentsMode;
  /** One test or describe per case of a table and per pass of a loop whose values the scan can work out. */
  expandCases?: boolean;
  readModule: ModuleReader | null;
  initializeModule?: (file: string) => boolean;
  /** The project root, left out of error messages so that the output has no absolute paths. */
  root: string | null;
  /** Whether the config runs the file as a benchmark; null takes it from the file's name, as Vitest 5's default does. */
  isBenchmarkFile?: boolean | null;
  /** What the config the file uses sets for its tests; null without a config. */
  config?: FileConfig | null;
  /** The interface Mocha's config sets for the tests: `describe` and `it`, or `suite` and `test`. */
  mochaInterface?: MochaInterface;
  /** The distinct case-title truncation settings for this file's Vitest projects. */
  titleThresholds?: (number | null)[];
  /** The framework a WebdriverIO config runs the specs with. */
  webdriverioFramework?: WebdriverIOFramework;
  /** Shared by the files of one scan, so that code many tests reach is read once. */
  graph?: DependencyGraph;
  /** Shared by the files of one scan, so that each module's exported values are worked out once. */
  exports?: ExportedValues;
  /** Shared by the files of one scan, so that the waits of a helper many tests call are counted once. */
  helperWaits?: HelperWaits;
  /** What the file's config runs with each of its tests: the config, setup files and setup projects. */
  runsWith?: RunsWith;
  /** Reads the snapshot files tests compare against; none when one file's code is scanned. */
  snapshotFiles?: SnapshotFiles;
  /** Additional package specifiers whose exports are read as this framework's test and assertion functions. */
  testPackages?: ReadonlySet<string>;
  /** Custom assertion helper names recognized in test bodies as runtime assertions. */
  assertionHelpers?: ReadonlySet<string>;
}

export interface FileResult extends FileRecords {
  unknownRegistration?: boolean;
  usesGlobals: boolean;
}

const TYPE_TEST = /\.(test|spec)-d\.[cm]?[jt]sx?$/;
const BENCHMARK = /\.(bench|benchmark)\.[cm]?[jt]sx?$/;

const ADAPTERS: Record<
  Framework,
  (parsed: ParsedFile, file: FileContext, readModule: ModuleReader | null, settings: FileSettings) => Adapter
> = {
  playwright: (parsed, file, readModule, settings) =>
    new PlaywrightAdapter(parsed.program, file, readModule, settings.testPackages),
  vitest: (parsed, file, readModule, settings) =>
    new VitestAdapter(parsed, file, readModule, settings.titleThresholds, settings.testPackages),
  jest: (parsed, file, readModule, settings) => new JestAdapter(parsed, file, readModule, settings.testPackages),
  mocha: (parsed, file, readModule, settings) =>
    new MochaAdapter(parsed, file, readModule, settings.mochaInterface, undefined, settings.testPackages),
  jasmine: (parsed, file, readModule, settings) => new JasmineAdapter(parsed, file, readModule, settings.testPackages),
  cypress: (parsed, file, readModule, settings) => new CypressAdapter(parsed, file, readModule, settings.testPackages),
  webdriverio: (parsed, file, readModule, settings) =>
    settings.webdriverioFramework === 'jasmine'
      ? new WebdriverIOJasmineAdapter(parsed, file, readModule, settings.testPackages)
      : new WebdriverIOMochaAdapter(parsed, file, readModule, settings.mochaInterface, settings.testPackages),
  node: (parsed, file, readModule, settings) => new NodeAdapter(parsed, file, readModule, settings.testPackages),
  bun: (parsed, file, readModule, settings) => new BunAdapter(parsed, file, readModule, settings.testPackages),
};

/** A file read for the scan: the scanned file, or a module a helper function is imported from. */
function frame(
  parsed: ParsedFile,
  relativeFilePath: string,
  settings: FileSettings,
  readModule: ModuleReader | null,
  exports: ExportedValues,
): Frame {
  const values = new Values(exports.reader(readModule));
  const file: FileContext = { source: parsed.source, values, version: settings.version };
  const adapter = ADAPTERS[settings.framework](parsed, file, readModule, settings);
  return { parsed, adapter, values: file.values, readModule, relativeFilePath };
}

/** The records of a file the scan read no tests from. */
export function noRecords(relativeFilePath: string): Omit<FileRecords, 'diagnostics'> {
  return { file: fileRecord(relativeFilePath, noHooks(), { suites: [], tests: [] }), suites: [], tests: [] };
}

export interface PlaywrightSelection {
  parsed: ParsedFile | null;
  imports: Set<string>;
  records: () => FileRecords | null;
}

/** Record module initialization in collection order. A spec that imports only Playwright needs its records only
 * when script filters or project dependencies select among its tests. */
export function playwrightSelection(
  module: ModuleSource | { reason: string },
  version: FileSettings['version'],
  preloaded?: Set<string>,
  testPackages?: ReadonlySet<string>,
): PlaywrightSelection {
  const imports = new Set<string>();
  if ('reason' in module) return { imports, parsed: null, records: () => null };
  const parsed = parseModule(module);
  let cached: FileRecords | null | undefined;
  const records = () => {
    if (cached === undefined) {
      const result = scanFile(parsed, module.relativeFilePath, {
        framework: 'playwright',
        version,
        readModule: module.readModule,
        comments: 'none',
        root: null,
        testPackages,
        initializeModule: (name) => {
          imports.add(name);
          return !preloaded?.has(name);
        },
      });
      cached = result.diagnostics.length || result.unknownRegistration ? null : result;
    }
    return cached;
  };
  if (importsFrom(parsed.program, initializesLocalModule)) records();
  return { imports, records, parsed };
}

function errorMessage(error: unknown, root: string | null): string {
  const message = error instanceof Error ? error.message : String(error);
  return root === null ? message : message.replaceAll(root, '.');
}

/** Reads one file: parse, extract, build records, and drop the AST. Never throws. */
export function scanFile(code: string | ParsedFile, relativeFilePath: string, settings: FileSettings): FileResult {
  try {
    const parsed = typeof code === 'string' ? parseFile(relativeFilePath, code) : code;
    const diagnostics: Diagnostic[] = [];
    if (parsed.error) {
      const { message, start, end } = parsed.error;
      diagnostics.push(
        toDiagnostic(
          problem(
            'parse-error',
            { start, end },
            `The file could not be parsed: ${message}`,
            snippet(parsed.source.slice(start, end)) || null,
          ),
          relativeFilePath,
          parsed.source,
        ),
      );
      // The parser keeps what it could read after some errors; after others it returns nothing.
      if (parsed.program.body.length === 0) return { ...noRecords(relativeFilePath), diagnostics, usesGlobals: false };
    }
    const exports = settings.exports ?? new ExportedValues();
    const main = frame(parsed, relativeFilePath, settings, settings.readModule, exports);
    const extraction = extract(
      main,
      (module: ModuleSource) => {
        const helper = parseModule(module);
        return helper.error ? null : frame(helper, module.relativeFilePath, settings, module.readModule, exports);
      },
      {
        expandCases: settings.expandCases ?? false,
        version: settings.version,
        collectImports: settings.framework === 'playwright' && settings.readModule !== null,
        initializeModule: settings.initializeModule,
        framework: settings.framework,
        testPackages: settings.testPackages,
        assertionHelpers: settings.assertionHelpers,
        helperWaits: settings.helperWaits,
      },
    );
    const isTypeTest = settings.framework === 'vitest' && TYPE_TEST.test(relativeFilePath);
    const unfollowed: Place[] = [];
    let partialHash: string | undefined;
    const incomplete = (error: unknown, offset: number) => {
      const at = parsed.source.position(offset);
      diagnostics.push({
        ...fileDiagnostic(
          'internal-error',
          relativeFilePath,
          `Dependency analysis failed unexpectedly: ${errorMessage(error, settings.root)}. Only the test file is included in its dependency hash.`,
        ),
        lineStart: at.line,
        columnStart: at.column,
      });
      partialHash ??= shortHash(parsed.source.text);
      return {
        hash: partialHash,
        files: [relativeFilePath],
        globs: [],
        unfollowed: [`${relativeFilePath}:${at.line}`],
      };
    };
    let dependencies: ReturnType<typeof fileDependencies>;
    try {
      const forTest = fileDependencies(
        settings.graph ?? new DependencyGraph(),
        main,
        extraction,
        isTypeTest,
        (place) => unfollowed.push(place),
        settings.runsWith,
        settings.snapshotFiles,
      );
      dependencies = (test: PendingTest) => {
        try {
          return forTest(test);
        } catch (error) {
          return incomplete(error, (test.site ?? test.call).start);
        }
      };
    } catch (error) {
      const fileOnly = incomplete(error, 0);
      dependencies = () => fileOnly;
    }
    const records = buildRecords(extraction, parsed, {
      relativeFilePath,
      framework: settings.framework,
      focusesLikeJasmine:
        settings.framework === 'jasmine' ||
        (settings.framework === 'webdriverio' && settings.webdriverioFramework === 'jasmine'),
      vitestConcurrency: settings.framework === 'vitest' ? concurrencyRules(settings.version, settings.patch) : null,
      narrowsVitestFocus:
        settings.framework === 'vitest' &&
        (atLeast(settings.version, 4, 1) || (settings.version?.[0] === 4 && (settings.patch ?? 0) >= 17)),
      comments: settings.comments,
      isTypeTest,
      // Vitest 5's default `benchmark.include`, when no config says.
      isBenchmarkFile:
        settings.framework === 'vitest' &&
        atLeast(settings.version, 5, 0) &&
        (settings.isBenchmarkFile ?? BENCHMARK.test(relativeFilePath)),
      config: settings.config ?? null,
      dependencies,
    });
    return {
      ...records,
      diagnostics: [
        ...diagnostics,
        ...records.diagnostics,
        ...unfollowed.map((place) => toDiagnostic(place.problem, place.relativeFilePath, place.source)),
      ],
      usesGlobals: extraction.usesGlobals,
      unknownRegistration: extraction.unknownRegistration,
    };
  } catch (error) {
    const message = errorMessage(error, settings.root);
    return {
      ...noRecords(relativeFilePath),
      diagnostics: [
        fileDiagnostic('internal-error', relativeFilePath, `Reading the file failed unexpectedly: ${message}`),
      ],
      usesGlobals: false,
    };
  }
}
