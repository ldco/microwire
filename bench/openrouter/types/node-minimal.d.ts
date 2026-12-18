// Minimal ambient declarations for the Node.js built-ins used by this package.
// They exist so `tsc --noEmit` can typecheck the package with zero npm
// dependencies (no @types/node install). Runtime behavior comes from Node 26.

declare var process: {
  argv: string[];
  env: Record<string, string | undefined>;
  exitCode: number | undefined;
  execPath: string;
  cwd(): string;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
};

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string): string;
  export function relative(from: string, to: string): string;
  export const sep: string;
  const path: {
    join: typeof join;
    resolve: typeof resolve;
    dirname: typeof dirname;
    basename: typeof basename;
    relative: typeof relative;
    sep: string;
  };
  export default path;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}

declare module "node:fs/promises" {
  export function mkdir(
    path: string,
    options?: { recursive?: boolean },
  ): Promise<string | undefined>;
  export function writeFile(
    path: string,
    data: string,
    encoding?: string,
  ): Promise<void>;
  export function readFile(path: string, encoding: string): Promise<string>;
  export function readdir(path: string): Promise<string[]>;
  export function rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void>;
}

declare module "node:fs" {
  export function mkdirSync(
    path: string,
    options?: { recursive?: boolean },
  ): string | undefined;
  export function mkdtempSync(prefix: string): string;
  export function writeFileSync(
    path: string,
    data: string,
    encoding?: string,
  ): void;
  export function rmSync(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): void;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:fs/promises" {
  export function mkdtemp(prefix: string): Promise<string>;
}

declare module "node:child_process" {
  export interface SpawnSyncOptions {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeout?: number;
    encoding?: string;
  }
  export interface SpawnSyncReturns {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: (Error & { code?: string | number }) | undefined;
    signal?: string | null;
  }
  export function spawnSync(
    file: string,
    args: readonly string[],
    options?: SpawnSyncOptions,
  ): SpawnSyncReturns;
  export interface ExecFileOptions {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeout?: number;
    encoding?: string;
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (
      error: (Error & { code?: number | string }) | null,
      stdout: string,
      stderr: string,
    ) => void,
  ): void;
}

declare module "node:test" {
  export function test(name: string, fn: () => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  interface Assert {
    ok(value: unknown, message?: string): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string): void;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    match(string: string, pattern: RegExp, message?: string): void;
    doesNotMatch(string: string, pattern: RegExp, message?: string): void;
    throws(fn: () => unknown, expected?: RegExp | Error, message?: string): void;
    rejects(
      fn: () => Promise<unknown>,
      expected?: RegExp | Error,
      message?: string,
    ): Promise<void>;
  }
  const assert: Assert;
  export default assert;
}
