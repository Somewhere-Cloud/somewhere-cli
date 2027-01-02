import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve } from 'node:path';
import type * as TypeScript from 'typescript';
import type { TypeError } from './typecheck.js';

// Use the compiler's generated column sets. In particular, ownerOnly can
// narrow the set on an owner + grant table, but not on every mixed scope.
function hiddenColumns(declaration: string) {
  const tables = new Map<string, { caller: Set<string>; owner: Set<string> }>();
  const columns = (union: string) => new Set(Array.from(union.matchAll(/"([^"]+)"/g), match => match[1]));
  for (const block of declaration.matchAll(/^  "([^"\n]+)": \{\n((?:    .*\n)+)  \};/gm)) {
    const caller = /^    branchOnly: (.+);$/m.exec(block[2]);
    if (!caller) continue;
    const owner = /^    ownerHidden: (.+);$/m.exec(block[2]);
    tables.set(block[1], { caller: columns(caller[1]), owner: columns(owner?.[1] ?? caller[1]) });
  }
  return tables;
}

/** Explain only a failing filter or sort, never another property in the same call. */
export function explainReadRules(projectDir: string, declaration: string, errors: TypeError[]): void {
  if (!errors.length || !declaration.includes('    branchOnly: ')) return;
  const relevant = errors.filter(e => ['TS2322', 'TS2345', 'TS2769', 'TS2375', 'TS2379'].includes(e.code));
  if (!relevant.length) return;
  const tables = hiddenColumns(declaration);
  const files = new Map<string, TypeScript.SourceFile>();
  let ts: typeof TypeScript;
  try { ts = createRequire(resolve(projectDir, 'package.json'))('typescript'); }
  catch { return; } // Advisory only. Never fetch a parser or change the compiler verdict.

  function literal(node: TypeScript.Node | undefined) {
    return node && ts.isStringLiteralLike(node) ? node.text : undefined;
  }
  function name(p: TypeScript.ObjectLiteralElementLike) {
    if (!p.name) return;
    if (ts.isComputedPropertyName(p.name)) return literal(p.name.expression);
    return ts.isIdentifier(p.name) ? p.name.text : literal(p.name);
  }
  function property(object: TypeScript.ObjectLiteralExpression, key: string) {
    return object.properties.find(p => name(p) === key);
  }
  function value(p: TypeScript.ObjectLiteralElementLike | undefined) {
    return p && ts.isPropertyAssignment(p) ? p.initializer : undefined;
  }
  for (const error of relevant) {
    try {
      let file = files.get(error.file);
      if (!file) {
        const path = realpathSync(resolve(projectDir, error.file));
        const local = relative(realpathSync(projectDir), path);
        if (isAbsolute(local) || /^\.\.(?:[\\/]|$)/.test(local)) continue;
        file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
        files.set(error.file, file);
      }
      const pos = file.getPositionOfLineAndCharacter(error.line - 1, error.column - 1);
      const at = (n: TypeScript.Node) => n.getStart() <= pos && pos < n.end;
      let call: TypeScript.CallExpression | undefined;
      let node: TypeScript.Node = file;
      for (;;) {
        const child: TypeScript.Node | undefined = ts.forEachChild(node, n => at(n) ? n : undefined);
        if (!child) break;
        if (ts.isCallExpression(child)) call = child;
        node = child;
      }
      if (!call) continue;
      const method = /^sw\.db\.(from|count|update|remove|delete|tx)$/.exec(call.expression.getText().replace(/\s/g, ''))?.[1];
      if (!method) continue;
      const [first, second] = call.arguments;
      const options = method !== 'tx' ? second
        : first && ts.isArrayLiteralExpression(first) ? first.elements.find(at) : undefined;
      if (!options || !ts.isObjectLiteralExpression(options) || property(options, 'asServer')
        || options.properties.some(ts.isSpreadAssignment)) continue;
      // With strict null checks off, an overload can point at the options object
      // and name a missing scope flag instead of pointing at the hidden sort key.
      const order = property(options, 'order');
      const sortOverload = method === 'from' && error.code === 'TS2769' && (
        (ts.isPropertyAccessExpression(call.expression) && at(call.expression.name))
        || (order?.name && at(order.name))
        || (pos === options.getStart() && /Property '(asServer|ownerOnly)' is missing/.test(error.message))
      );
      if (!at(options) && !sortOverload) continue;
      const table = literal(method === 'tx' ? value(property(options, 'table')) : first);
      const rules = table && tables.get(table);
      if (!rules) continue;
      const owner = property(options, 'ownerOnly');
      if (owner && value(owner)?.kind !== ts.SyntaxKind.TrueKeyword) continue;
      const hidden = owner ? rules.owner : rules.caller;
      const where = property(options, 'where');
      // With owner + grant, TypeScript can point at the options object
      // and ask for ownerOnly instead of pointing at the hidden key.
      const whole = pos === options.getStart() && error.message.includes("Property 'ownerOnly' is missing");
      let column: string | undefined;
      let action = 'Filter';
      const forbidden = /not assignable to type '(?:undefined|never)'/.test(error.message);
      if (where && (whole || (at(where) && forbidden))) {
        const filter = value(where);
        if (filter && ts.isObjectLiteralExpression(filter)) {
          const or = value(property(filter, '$or'));
          const row = or && ts.isArrayLiteralExpression(or) ? or.elements.find(at) : undefined;
          const keys = row && ts.isObjectLiteralExpression(row) ? row.properties : filter.properties;
          const key = keys.find(p => p.name && (whole || at(p.name)) && hidden.has(name(p) ?? ''));
          if (key) column = name(key);
        } else {
          column = /Types of property '([^']+)' are incompatible/.exec(error.message)?.[1];
        }
      }
      if (!column && order && method === 'from' && (whole || sortOverload || at(order))) {
        const sort = value(order);
        const entries = sort && ts.isArrayLiteralExpression(sort) && sort.elements.some(ts.isArrayLiteralExpression)
          ? sort.elements : [sort];
        const allKeys = sortOverload || whole || (order.name && at(order.name));
        for (const entry of entries) {
          const key = entry && ts.isArrayLiteralExpression(entry) ? entry.elements[0] : entry;
          // In a list, TypeScript points at the whole [column, direction] entry.
          if (!key || (!allKeys && !at(key) && pos !== entry?.getStart())) continue;
          const candidate = literal(key);
          if (candidate && hidden.has(candidate)) { column = candidate; break; }
        }
        action = 'Sort';
      }
      if (!column || !hidden.has(column)) continue;
      error.message += `\nhint: The read rules for "${table}" hide "${column}" from some readers. ${action} by a column all readers can see, or check the caller's permission, then call sw.db.server.${method === 'delete' ? 'remove' : method}.`;
    } catch { /* Keep the original diagnostic if the file changed during the check. */ }
  }
}
