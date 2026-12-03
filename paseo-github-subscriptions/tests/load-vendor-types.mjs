// 上游副本有 TypeScript 参数属性。测试转换副本，其他文件由 Node 去掉类型。
import './resolve-js-to-ts.mjs';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const vendor = new URL('../server/vendor/paseo-', import.meta.url).href;

registerHooks({
  load(url, context, next) {
    if (!url.startsWith(vendor) || !url.endsWith('.ts')) return next(url, context);
    const ts = require('typescript');
    const fileName = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(fileName, 'utf8'), {
      fileName,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, inlineSourceMap: true },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
