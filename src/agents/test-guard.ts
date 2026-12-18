import { basename } from "node:path";

const TEST_NAME = /\.(test|spec)\./;

/** A file under one of the target's test directories, or named *.test.* / *.spec.*. */
export function isTestFile(path: string, testDirs: readonly string[]): boolean {
  if (TEST_NAME.test(basename(path))) {
    return true;
  }
  return testDirs.some((dir) => path === dir || path.startsWith(`${dir}/`));
}

/** Test files that are changed after a Tirion call but were not before it. */
export function testsTouched(before: readonly string[], after: readonly string[], testDirs: readonly string[]): string[] {
  const known = new Set(before);
  return [...new Set(after)].filter((path) => !known.has(path) && isTestFile(path, testDirs));
}
