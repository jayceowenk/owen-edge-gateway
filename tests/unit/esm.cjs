// Jest 29 loads the ESM-only jose dependency through its CJS runtime.
const ts = require('typescript');
module.exports = {
  process(source) {
    const compilerOptions = {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    };
    return { code: ts.transpileModule(source, { compilerOptions }).outputText };
  },
};
