// Module hook for running src/*.ts straight from source with Node's type stripping (Node >= 22.18):
// the sources import siblings as "./x.js" (what tsc emits), so a missing relative .js is tried as .ts.
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
    throw error;
  }
}
