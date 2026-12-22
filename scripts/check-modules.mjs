// Syntax-check the server, scripts and tests without running seeds or opening sockets.
// The frontend binding check covers application JS and JSX separately.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const paths = ['backend/src', 'backend/test', 'backend/scripts', 'backend/ocr', 'frontend/scripts', 'frontend/test', 'scripts'];
const files = paths.flatMap(dir => readdirSync(dir, { recursive: dir !== 'backend/ocr' })
  .filter(file => /\.m?js$/.test(file)).map(file => join(dir, file)));
const program = ts.createProgram(files, {
  noEmit: true, allowJs: true, noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.Latest,
});
const diagnostics = program.getSyntacticDiagnostics();
if (diagnostics.length) {
  console.error(ts.formatDiagnostics(diagnostics, ts.createCompilerHost(program.getCompilerOptions())));
  process.exitCode = 1;
} else {
  console.log('Checked', files.length, 'server, test and tooling modules');
}
