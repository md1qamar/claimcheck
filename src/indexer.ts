import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { walkWorkspaceFiles } from './manifest.js';
import type { FlagEntry, RepoIndex, RouteEntry, SymbolEntry } from './types.js';

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx']);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function getLine(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function indexTypeScriptFile(
  relPath: string,
  content: string,
  symbols: SymbolEntry[],
  flags: FlagEntry[],
  routes: RouteEntry[]
): void {
  const scriptKind = relPath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : relPath.endsWith('.jsx')
    ? ts.ScriptKind.JSX
    : relPath.endsWith('.ts')
    ? ts.ScriptKind.TS
    : ts.ScriptKind.JS;

  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );

  const reExported = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name) {
      symbols.push({
        name: node.name.text,
        kind: 'function',
        file: relPath,
        line: getLine(sourceFile, node.name.getStart(sourceFile)),
        exported: hasExportModifier(node),
      });
    } else if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      const exported = hasExportModifier(node);
      symbols.push({
        name: className,
        kind: 'class',
        file: relPath,
        line: getLine(sourceFile, node.name.getStart(sourceFile)),
        exported,
      });
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          symbols.push({
            name: member.name.text,
            kind: 'method',
            file: relPath,
            line: getLine(sourceFile, member.name.getStart(sourceFile)),
            exported,
            parent: className,
          });
        }
      }
    } else if (ts.isInterfaceDeclaration(node)) {
      symbols.push({
        name: node.name.text,
        kind: 'interface',
        file: relPath,
        line: getLine(sourceFile, node.name.getStart(sourceFile)),
        exported: hasExportModifier(node),
      });
    } else if (ts.isTypeAliasDeclaration(node)) {
      symbols.push({
        name: node.name.text,
        kind: 'type',
        file: relPath,
        line: getLine(sourceFile, node.name.getStart(sourceFile)),
        exported: hasExportModifier(node),
      });
    } else if (ts.isEnumDeclaration(node)) {
      symbols.push({
        name: node.name.text,
        kind: 'enum',
        file: relPath,
        line: getLine(sourceFile, node.name.getStart(sourceFile)),
        exported: hasExportModifier(node),
      });
    } else if (ts.isVariableStatement(node)) {
      const exported = hasExportModifier(node);
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const isFnInit =
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
          symbols.push({
            name: decl.name.text,
            kind: isFnInit ? 'function' : 'variable',
            file: relPath,
            line: getLine(sourceFile, decl.name.getStart(sourceFile)),
            exported,
          });
        }
      }
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) {
        reExported.add(spec.name.text);
        if (spec.propertyName) {
          reExported.add(spec.propertyName.text);
        }
      }
    } else if (ts.isStringLiteralLike(node)) {
      const text = node.text.trim();
      if (/^--[a-z][a-z0-9-]{1,40}$/.test(text)) {
        flags.push({
          flag: text,
          file: relPath,
          line: getLine(sourceFile, node.getStart(sourceFile)),
        });
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text.toLowerCase();
      if (HTTP_METHODS.has(methodName) && node.arguments.length >= 1) {
        const firstArg = node.arguments[0];
        if (ts.isStringLiteralLike(firstArg) && firstArg.text.startsWith('/')) {
          routes.push({
            method: methodName.toUpperCase(),
            path: firstArg.text,
            file: relPath,
            line: getLine(sourceFile, firstArg.getStart(sourceFile)),
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  if (reExported.size > 0) {
    for (const sym of symbols) {
      if (sym.file === relPath && reExported.has(sym.name)) {
        sym.exported = true;
      }
    }
  }
}

function indexPythonFile(
  relPath: string,
  content: string,
  symbols: SymbolEntry[],
  flags: FlagEntry[],
  routes: RouteEntry[]
): void {
  const lines = content.split(/\r?\n/);
  let currentClass: { name: string; indent: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;
    if (currentClass && indent <= currentClass.indent && !trimmed.startsWith('@')) {
      currentClass = null;
    }

    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (classMatch) {
      const name = classMatch[1];
      symbols.push({
        name,
        kind: 'class',
        file: relPath,
        line: lineNum,
        exported: !name.startsWith('_'),
      });
      currentClass = { name, indent };
      continue;
    }

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (defMatch) {
      const name = defMatch[1];
      const isMethod = Boolean(currentClass && indent > currentClass.indent);
      symbols.push({
        name,
        kind: isMethod ? 'method' : 'function',
        file: relPath,
        line: lineNum,
        exported: !name.startsWith('_'),
        ...(isMethod && currentClass ? { parent: currentClass.name } : {}),
      });
      continue;
    }

    const routeDec = /^@[A-Za-z_][A-Za-z0-9_]*\.(get|post|put|patch|delete|route)\(\s*["'](\/[^"']*)["']/i.exec(
      trimmed
    );
    if (routeDec) {
      routes.push({
        method: routeDec[1].toUpperCase(),
        path: routeDec[2],
        file: relPath,
        line: lineNum,
      });
    }

    const argMatches = trimmed.matchAll(/["'](--[a-z][a-z0-9-]{1,40})["']/g);
    for (const m of argMatches) {
      flags.push({
        flag: m[1],
        file: relPath,
        line: lineNum,
      });
    }
  }
}

function readPackageScripts(rootDir: string): Record<string, string> {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return {};
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    return pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  } catch {
    return {};
  }
}

function getGitChangedFiles(
  rootDir: string,
  baseRef?: string
): RepoIndex['gitChangedFiles'] {
  const added = new Set<string>();
  const modified = new Set<string>();
  const deleted = new Set<string>();

  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return { added, modified, deleted, available: false };
  }

  if (baseRef) {
    const diffRes = spawnSync('git', ['diff', '--name-status', baseRef], {
      cwd: rootDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (diffRes.status === 0) {
      for (const line of diffRes.stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\t+/);
        if (parts.length < 2) continue;
        const code = parts[0];
        const filePath = parts[parts.length - 1].replace(/\\/g, '/');
        if (code.startsWith('A')) added.add(filePath);
        else if (code.startsWith('D')) deleted.add(filePath);
        else modified.add(filePath);
      }
    }
  }

  const statusRes = spawnSync('git', ['status', '--porcelain'], {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (statusRes.status === 0) {
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (!rawLine || rawLine.length < 4) continue;
      const xy = rawLine.slice(0, 2);
      const rest = rawLine.slice(3).trim();
      const arrowIdx = rest.indexOf(' -> ');
      const filePath = (arrowIdx >= 0 ? rest.slice(arrowIdx + 4) : rest).replace(/\\/g, '/');
      if (xy.includes('?') || xy.includes('A')) added.add(filePath);
      else if (xy.includes('D')) deleted.add(filePath);
      else modified.add(filePath);
    }
  }

  return { added, modified, deleted, available: true };
}

/**
 * Indexes repository files, TypeScript/JavaScript/Python AST symbols, CLI flags, routes, and git changes.
 */
export function buildRepoIndex(
  rootDir: string,
  options: { baseRef?: string; extraIgnore?: string[] } = {}
): RepoIndex {
  const resolvedRoot = path.resolve(rootDir);
  const relFiles = walkWorkspaceFiles(resolvedRoot, { extraIgnore: options.extraIgnore });
  const files = new Set(relFiles);
  const symbols: SymbolEntry[] = [];
  const flags: FlagEntry[] = [];
  const routes: RouteEntry[] = [];

  for (const rel of relFiles) {
    const ext = path.extname(rel).toLowerCase();
    if (!TS_JS_EXTS.has(ext) && ext !== '.py') continue;
    const fullPath = path.join(resolvedRoot, rel);
    const stat = fs.statSync(fullPath);
    if (stat.size > 1024 * 1024) continue;
    const content = fs.readFileSync(fullPath, 'utf8');

    if (TS_JS_EXTS.has(ext)) {
      indexTypeScriptFile(rel, content, symbols, flags, routes);
    } else if (ext === '.py') {
      indexPythonFile(rel, content, symbols, flags, routes);
    }
  }

  const symbolsByName = new Map<string, SymbolEntry[]>();
  for (const sym of symbols) {
    const existing = symbolsByName.get(sym.name);
    if (existing) {
      existing.push(sym);
    } else {
      symbolsByName.set(sym.name, [sym]);
    }
  }

  return {
    rootDir: resolvedRoot,
    files,
    symbols,
    symbolsByName,
    flags,
    routes,
    scripts: readPackageScripts(resolvedRoot),
    gitChangedFiles: getGitChangedFiles(resolvedRoot, options.baseRef),
  };
}
