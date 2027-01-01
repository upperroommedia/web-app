// While a predecessor drains, its pinned workflows call the successor's
// activities, and its open runs continue as new on the successor. Compare the
// two source trees before anything is deployed. This reads source only: it never
// loads application code, credentials or a provider.
//
// Assignability alone is not enough. TypeScript lets a renamed optional field
// pass, and such a field can carry a user's approval. So every shape that
// crosses builds is also written out in full, and any difference between the two
// texts is refused until someone accepts that exact difference by name.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const worker = 'apps/temporal-worker/src/';
const queues = ['urm-controls', 'urm-email', 'urm-images', 'urm-media', 'urm-orchestration', 'urm-search'];

/** A contract counts only for the exact, unmodified commit that a build names. */
export function verifyTree(root, buildId, run = execFileSync) {
  assert.match(buildId, /^[a-f0-9]{40}$/);
  const git = (...args) => String(run('git', ['-C', root, ...args], { encoding: 'utf8' })).trim();
  assert.equal(git('rev-parse', 'HEAD'), buildId, 'The source tree is not the commit of build ' + buildId);
  assert.equal(git('status', '--porcelain'), '', 'The source tree of build ' + buildId + ' has local changes');
}

/** Every field, literal and optional mark of a type, in one fixed order. */
export function describeType(checker, type, open = []) {
  const T = ts.TypeFlags;
  const inner = (t) => describeType(checker, t, [...open, type]);
  if (type.flags & T.Any) return 'any';
  if (type.flags & T.Unknown) return 'unknown';
  if (type.flags & T.Boolean) return 'boolean';
  if (type.isUnion()) return [...new Set(type.types.map(inner))].sort().join(' | ').replace('false | true', 'boolean');
  if (type.flags & T.TypeParameter) return 'parameter ' + (type.getConstraint() ? inner(type.getConstraint()) : 'unknown');
  if (!(type.flags & (T.Object | T.Intersection))) return checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);
  if (open.includes(type)) return '^' + (open.length - open.lastIndexOf(type));
  if (checker.isTupleType(type)) return '[' + checker.getTypeArguments(type).map((t, i) => inner(t) + (type.target.elementFlags[i] === ts.ElementFlags.Required ? '' : ' (flag ' + type.target.elementFlags[i] + ')')).join(', ') + ']';
  if (checker.isArrayType(type)) return 'Array<' + inner(checker.getTypeArguments(type)[0]) + '>';
  const { symbol } = type;
  // Date, Timestamp and the like are the same thing in both trees.
  if (symbol && symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface) && symbol.declarations?.every((d) => /[/]node_modules[/]/.test(d.getSourceFile().fileName)))
    return symbol.name + '<' + (type.target ? checker.getTypeArguments(type) : []).map(inner).join(', ') + '>';
  const calls = type.getCallSignatures().map((s) => describeSignature(checker, s, inner));
  const keys = checker.getIndexInfosOfType(type).map((i) => '[' + inner(i.keyType) + ']: ' + inner(i.type));
  const fields = checker
    .getPropertiesOfType(type)
    .map((p) => p.name + (p.flags & ts.SymbolFlags.Optional ? '?' : '') + ': ' + inner(checker.getTypeOfSymbol(p)))
    .sort();
  return '{ ' + [...calls, ...keys, ...fields].join('; ') + ' }';
}
const describeSignature = (checker, s, inner) =>
  '(' +
  s.getParameters().map((p) => {
    const d = p.valueDeclaration && ts.isParameter(p.valueDeclaration) ? p.valueDeclaration : undefined;
    return (d?.dotDotDotToken ? '...' : '') + (d && checker.isOptionalParameter(d) ? '?' : '') + inner(checker.getTypeOfSymbol(p));
  }).join(', ') +
  ') => ' + inner(checker.getAwaitedType(s.getReturnType()) ?? s.getReturnType());
const describeCallable = (checker, type) =>
  checker.getNonNullableType(type).getCallSignatures().map((s) => describeSignature(checker, s, (t) => describeType(checker, t))).join(' & ');

/** Where a workflow file sends its work: each queue expression with the name it belongs to. */
function describeQueues(source) {
  const found = [];
  const owner = (node) => {
    for (let n = node.parent; n; n = n.parent)
      if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isPropertyAssignment(n)) && n.name && n.name.getText() !== 'taskQueue') return n.name.getText();
    return '';
  };
  const text = (node) => node.getText().replace(/\s+/g, ' ');
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'taskQueue') found.push(owner(node) + ' uses ' + text(node.initializer));
    else if (ts.isStringLiteralLike(node) && /^urm-/.test(node.text)) found.push(owner(node) + ' names ' + node.text);
    // The rules that turn a project into a queue name are compared whole.
    else if (ts.isFunctionDeclaration(node) && /[rR]outi/.test(node.name?.text ?? '')) found.push(text(node));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.join('\n');
}

function readTree(checker, program, root) {
  const file = (path) => {
    const source = program.getSourceFile(resolve(root, worker + path));
    assert(source, 'Missing worker source ' + path);
    return source;
  };
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(file('workflows/index.ts')));
  const workflowTypes = exported.map((s) => s.name).sort();
  // Everything that one build can hand to another, written out in full. A run
  // that continues as new gives the next build exactly its workflow's inputs.
  const shapes = new Map();
  for (const symbol of exported) {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const type = checker.getTypeOfSymbol(target);
    assert(!isAny(type), 'A workflow type did not resolve: ' + symbol.name);
    // A signal or query definition is exported here too. It is compared as a message.
    const text = describeCallable(checker, type);
    if (text) shapes.set('workflow:' + symbol.name, text);
  }

  // Names that any workflow of this build can schedule.
  const called = new Set();
  // Signals, queries and updates cross builds: any run can address any other run.
  const messages = new Map();
  const inTree = resolve(root, worker + 'workflows') + sep;
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(inTree)) continue;
    const queueUse = describeQueues(source);
    if (queueUse) shapes.set('queues:' + source.fileName.slice(inTree.length), queueUse);
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^proxy(Local)?Activities$/.test(node.expression.text)
      ) {
        assert(node.typeArguments?.length === 1, 'An untyped activity proxy cannot be checked: ' + source.fileName);
        const type = checker.getTypeFromTypeNode(node.typeArguments[0]);
        assert(!(type.flags & ts.TypeFlags.Any), 'An activity proxy type did not resolve: ' + source.fileName);
        for (const p of checker.getPropertiesOfType(type)) {
          called.add(p.name);
          // What the workflow sends and reads. The registry can show less: TypeScript
          // drops a field that only one of several results has.
          const key = 'call:' + p.name;
          const text = describeCallable(checker, checker.getTypeOfSymbolAtLocation(p, node));
          shapes.set(key, [...new Set([...(shapes.get(key)?.split('\n') ?? []), text])].sort().join('\n'));
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^define(Signal|Query|Update)$/.test(node.expression.text)
      ) {
        const [name] = node.arguments;
        assert(name && ts.isStringLiteral(name), 'A message without a literal name cannot be checked: ' + source.fileName);
        const key = node.expression.text.slice(6).toLowerCase() + ':' + name.text;
        const types = (node.typeArguments ?? []).map((t) => checker.getTypeFromTypeNode(t));
        assert(types.every((t) => !isAny(t)), 'A message type did not resolve: ' + key);
        messages.set(key, [...(messages.get(key) ?? []), types]);
        const text = types.map((t) => describeType(checker, t)).join(' => ');
        shapes.set('message:' + key, [...new Set([...(shapes.get('message:' + key)?.split('\n') ?? []), text])].sort().join('\n'));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert(called.size > 0);

  // The factories that a worker of each role really registers.
  const activities = file('runtime/activities.ts');
  let factories;
  const find = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'factories') {
      assert(!factories, 'More than one activity registry');
      factories = node;
    }
    ts.forEachChild(node, find);
  };
  find(activities);
  assert(factories, 'Missing activity registry');
  const registry = checker.getTypeAtLocation(factories);
  const registered = new Map();
  assert.deepEqual(checker.getPropertiesOfType(registry).map((p) => p.name).sort(), queues);
  for (const queue of queues) {
    const factory = checker.getTypeOfSymbolAtLocation(registry.getProperty(queue), factories);
    const signatures = factory.getCallSignatures();
    assert.equal(signatures.length, 1);
    const surface = signatures[0].getReturnType();
    assert(!(surface.flags & ts.TypeFlags.Any), 'Untyped activity registry for ' + queue);
    // Spreading a condition gives a union. Only a member of every branch is certain.
    const branches = surface.isUnion() ? surface.types : [surface];
    for (const branch of branches)
      for (const p of checker.getPropertiesOfType(branch)) {
        const key = queue + '/' + p.name;
        const certain =
          !(p.flags & ts.SymbolFlags.Optional) && branches.every((b) => b.getProperty(p.name) !== undefined);
        const prior = registered.get(key);
        registered.set(key, { certain, types: [...(prior?.types ?? []), checker.getTypeOfSymbolAtLocation(p, factories)] });
      }
  }
  for (const [key, { types }] of registered)
    if (called.has(key.split('/')[1])) shapes.set('activity:' + key, [...new Set(types.map((t) => describeCallable(checker, t)))].sort().join('\n'));
  return { workflowTypes, called, registered, messages, shapes };
}

function signature(checker, type) {
  const signatures = checker.getNonNullableType(type).getCallSignatures();
  if (signatures.length !== 1) return undefined;
  const [s] = signatures;
  const parameters = s.getParameters().map((p) => ({
    type: checker.getTypeOfSymbol(p),
    optional: Boolean(p.valueDeclaration && ts.isParameter(p.valueDeclaration) && checker.isOptionalParameter(p.valueDeclaration)),
    rest: Boolean(p.valueDeclaration && ts.isParameter(p.valueDeclaration) && p.valueDeclaration.dotDotDotToken),
  }));
  const result = checker.getAwaitedType(s.getReturnType()) ?? s.getReturnType();
  return { parameters, result, declaration: s };
}
/** The part of two descriptions that differs, with a little of what surrounds it.
 * Never shortened: a person accepts the whole difference, so all of it must be shown. */
function excerpt(before, after) {
  let start = 0,
    end = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const cut = (text) => text.slice(Math.max(0, start - 60), text.length - Math.max(0, end - 40));
  return { before: cut(before), after: cut(after) };
}
const isAny = (type) => Boolean(type.flags & ts.TypeFlags.Any);

/** Undefined when `next` accepts every input `prior` accepted and returns only results `prior` could return. */
function difference(checker, prior, next) {
  const a = signature(checker, prior),
    b = signature(checker, next);
  if (!a || !b) return 'not a single callable activity';
  for (const [index, p] of b.parameters.entries()) {
    const old = a.parameters[index];
    if (!old) {
      if (!p.optional && !p.rest) return 'input ' + (index + 1) + ' is new and required';
      continue;
    }
    if (isAny(old.type) !== isAny(p.type)) return 'input ' + (index + 1) + ' has no checkable type';
    if (old.optional && !p.optional && !p.rest) return 'input ' + (index + 1) + ' became required';
    if (!checker.isTypeAssignableTo(old.type, p.type)) return 'input ' + (index + 1) + ' no longer accepts the old value';
  }
  if (a.parameters.length > b.parameters.length) return 'an input was removed';
  if (isAny(a.result) !== isAny(b.result)) return 'the result has no checkable type';
  // The workflow ignores the value of an activity that used to return nothing.
  if (!(a.result.flags & ts.TypeFlags.Void) && !checker.isTypeAssignableTo(b.result, a.result))
    return 'the result can hold a value that the old workflow does not know';
  return undefined;
}

function compare(checker, caller, server) {
  const gaps = { workflowTypes: [], activities: [], messages: [], changes: [] };
  for (const name of caller.workflowTypes) if (!server.workflowTypes.includes(name)) gaps.workflowTypes.push(name);
  let checked = 0;
  for (const [key, prior] of caller.registered) {
    const [queue, name] = key.split('/');
    if (!caller.called.has(name)) continue;
    checked++;
    const next = server.registered.get(key);
    if (!next || (prior.certain && !next.certain)) {
      gaps.activities.push({ queue, name, reason: 'removed' });
      continue;
    }
    const reason = prior.types.flatMap((p) => next.types.map((n) => difference(checker, p, n))).find(Boolean);
    if (reason) gaps.activities.push({ queue, name, reason });
  }
  for (const [key, before] of caller.shapes) {
    const after = server.shapes.get(key);
    if (after === before) continue;
    // What is gone completely is reported above, except for a workflow's queues.
    // A call that is gone is only work that the next build no longer needs.
    if (after === undefined && !key.startsWith('queues:')) continue;
    gaps.changes.push({
      // Accepting one difference never accepts the next one in the same place.
      name: key + ':changed:' + createHash('sha256').update(JSON.stringify([before, after ?? null])).digest('hex').slice(0, 12),
      ...excerpt(before, after ?? ''),
    });
  }
  gaps.changes.sort((a, b) => a.name.localeCompare(b.name));
  // Either side can be the sender, so the types must agree in both directions.
  for (const [key, prior] of caller.messages) {
    const next = server.messages.get(key);
    const same = (a, b) =>
      a.length === b.length && a.every((t, i) => checker.isTypeAssignableTo(t, b[i]) && checker.isTypeAssignableTo(b[i], t));
    if (!next) gaps.messages.push(key + ':removed');
    else if (!prior.every((a) => next.every((b) => same(a, b)))) gaps.messages.push(key + ':changed');
  }
  gaps.messages.sort();
  gaps.activities.sort((a, b) => (a.queue + a.name).localeCompare(b.queue + b.name));
  assert(checked > 20, 'The activity registry was not read');
  // Nothing can compare what these fields really hold. `check` prints them.
  const opaque = [...caller.shapes].filter(([key, text]) => !key.startsWith('call:') && /(^|[^"\w])(any|unknown)([^"\w]|$)/.test(text)).map(([key]) => key).sort();
  return { checked, ...gaps, opaque };
}

const isBuilt = (path) => path.endsWith('.d.ts') && !/[/]node_modules[/]/.test(path) && existsSync(path.slice(0, -5) + '.js');
/** Workspace packages are imported by their build output. Read their sources instead. */
function sourceHost(options) {
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
  const sourceOf = (path) => [path, path.replace(/[/]lib[/](?!.*[/]lib[/])/, '/src/')].map((p) => p.slice(0, -5) + '.ts').find((p) => existsSync(p));
  host.resolveModuleNameLiterals = (names, file, redirect) =>
    names.map((name) => {
      const found = ts.resolveModuleName(name.text, file, options, host, cache, redirect);
      const path = found.resolvedModule?.resolvedFileName;
      const source = path && isBuilt(path) && sourceOf(path);
      const own = source || (path && !/[/]node_modules[/]/.test(path) && path);
      // TypeScript merges files whose package has the same name and version. The two trees
      // hold such packages with different contents, so leave that identity out.
      return own
        ? {
            ...found,
            resolvedModule: {
              ...found.resolvedModule,
              packageId: undefined,
              ...(source && { resolvedFileName: source, extension: '.ts', isExternalLibraryImport: false }),
            },
          }
        : found;
    });
  return host;
}

/** `forward`: what the old workflows need from the new workers. `backward`: what a
 * run already on the new build would miss if the routes returned to the old one. */
export function compareWorkerTrees(fromRoot, toRoot) {
  const roots = [fromRoot, toRoot].map((p) => realpathSync(p));
  const { config, error } = ts.readConfigFile(resolve(roots[1], 'apps/temporal-worker/tsconfig.json'), ts.sys.readFile);
  assert(!error);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, resolve(roots[1], 'apps/temporal-worker'));
  const settings = { ...options, noEmit: true, rootDir: undefined, outDir: undefined };
  const program = ts.createProgram(
    [...new Set(roots)].flatMap((root) => ['workflows/index.ts', 'runtime/activities.ts'].map((p) => resolve(root, worker + p))),
    settings,
    sourceHost(settings)
  );
  // Git ignores build output, so `verifyTree` cannot see that it is stale.
  const built = program.getSourceFiles().find((f) => isBuilt(f.fileName));
  assert(!built, 'Only build output describes this file, and it may be stale: ' + built?.fileName);
  // An unresolved import silently becomes `any` and would hide a difference.
  const unresolved = program
    .getSemanticDiagnostics()
    .filter((d) => d.code === 2307 || d.code === 2305 || d.code === 2304);
  assert.equal(
    unresolved.length,
    0,
    'Build the workspace packages in both trees first: ' +
      unresolved.slice(0, 3).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; ')
  );
  const checker = program.getTypeChecker();
  const [from, to] = roots.map((root) => readTree(checker, program, root));
  return { schemaVersion: 2, forward: compare(checker, from, to), backward: compare(checker, to, from) };
}

/** Bind the comparison to both build IDs. A gap can only be accepted by naming it exactly.
 * With `messagesOnly`, `from` is the build of the YouTube computer. It serves only its
 * own queue, so its runs share nothing with other builds except messages. */
export function checkWorkerContract({ from, to, fromRoot, toRoot, accepted = [], messagesOnly = false, verify = verifyTree, compareTrees = compareWorkerTrees }) {
  verify(fromRoot, from);
  verify(toRoot, to);
  const { forward, backward } = compareTrees(fromRoot, toRoot);
  const changes = forward.changes.filter((c) => !messagesOnly || c.name.startsWith('message:'));
  // An incompatible value is also a changed shape. Its reason is shown with the change.
  const reasons = new Map(forward.activities.map((a) => ['activity:' + a.queue + '/' + a.name, a.reason]));
  const removed = [
    ...forward.messages.filter((m) => m.endsWith(':removed')).map((m) => 'message:' + m),
    ...(messagesOnly ? [] : forward.activities.filter((a) => a.reason === 'removed').map((a) => 'activity:' + a.queue + '/' + a.name + ':removed')),
  ];
  const open = [...(messagesOnly ? [] : forward.workflowTypes.map((name) => 'workflow:' + name + ':removed')), ...changes.map((c) => c.name)];
  const named = new Set(changes.map((c) => c.name.replace(/:changed:[a-f0-9]{12}$/, '')));
  if (!messagesOnly)
    for (const [key, reason] of reasons) assert(reason === 'removed' || named.has(key), 'A difference has no description: ' + key);
  for (const m of forward.messages) assert(m.endsWith(':removed') || named.has('message:' + m.replace(/:changed$/, '')), 'A difference has no description: ' + m);
  // A removed activity or message strands a waiting run, so it can never be
  // waved through: stop using it, retire the builds that still do, then remove
  // it. A removed workflow type can be named, and the controller then proves
  // that no open run or accepted work uses it.
  const refused = [...removed, ...open.filter((gap) => !accepted.includes(gap))];
  if (refused.length) {
    const explain = (gap) => {
      const change = changes.find((c) => c.name === gap);
      if (!change) return gap;
      const reason = reasons.get(gap.replace(/:changed:[a-f0-9]{12}$/, ''));
      return gap + (reason ? '\n    incompatible: ' + reason : '') + '\n    was: ' + change.before + '\n    now: ' + change.after;
    };
    throw Object.assign(new Error('WORKER_CONTRACT_INCOMPATIBLE\n' + refused.map(explain).join('\n')), { code: 'WORKER_CONTRACT_INCOMPATIBLE', gaps: refused });
  }
  const receipt = messagesOnly
    ? { schemaVersion: 2, from, to, scope: 'messages', accepted: open.sort() }
    : {
        schemaVersion: 2,
        from,
        to,
        checked: forward.checked,
        accepted: open.sort(),
        opaque: forward.opaque,
        removedWorkflowTypes: forward.workflowTypes,
        backward: { workflowTypes: backward.workflowTypes, activities: backward.activities, messages: backward.messages, changes: backward.changes.map((c) => c.name) },
      };
  return { ...receipt, digest: createHash('sha256').update(JSON.stringify(receipt)).digest('hex') };
}
/** An acceptance that no comparison needs is a mistake, or belongs to another commit. */
export function assertAcceptedUsed(accepted, receipts) {
  const used = new Set(receipts.flatMap((r) => r.accepted));
  assert.deepEqual(accepted.filter((a) => !used.has(a)), [], 'An accepted contract difference no longer exists');
}
