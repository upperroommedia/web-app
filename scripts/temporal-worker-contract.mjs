// While a predecessor drains, its pinned workflows call the successor's
// activities, and its open runs continue as new on the successor. Compare the
// two source trees before anything is deployed. This reads types only: it never
// loads application code, credentials or a provider.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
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

function readTree(checker, program, root) {
  const file = (path) => {
    const source = program.getSourceFile(resolve(root, worker + path));
    assert(source, 'Missing worker source ' + path);
    return source;
  };
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(file('workflows/index.ts')));
  const workflowTypes = exported.map((s) => s.name).sort();

  // Names that any workflow of this build can schedule.
  const called = new Set();
  // Signals, queries and updates cross builds: any run can address any other run.
  const messages = new Map();
  const inTree = resolve(root, worker + 'workflows') + sep;
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(inTree)) continue;
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^proxy(Local)?Activities$/.test(node.expression.text)
      ) {
        assert(node.typeArguments?.length === 1, 'An untyped activity proxy cannot be checked: ' + source.fileName);
        const type = checker.getTypeFromTypeNode(node.typeArguments[0]);
        assert(!(type.flags & ts.TypeFlags.Any), 'An activity proxy type did not resolve: ' + source.fileName);
        for (const p of checker.getPropertiesOfType(type)) called.add(p.name);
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
  return { workflowTypes, called, registered, messages };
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
  const gaps = { workflowTypes: [], activities: [], messages: [] };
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
  return { checked, ...gaps };
}

/** `forward`: what the old workflows need from the new workers. `backward`: what a
 * run already on the new build would miss if the routes returned to the old one. */
export function compareWorkerTrees(fromRoot, toRoot) {
  const roots = [fromRoot, toRoot].map((p) => realpathSync(p));
  const { config, error } = ts.readConfigFile(resolve(roots[1], 'apps/temporal-worker/tsconfig.json'), ts.sys.readFile);
  assert(!error);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, resolve(roots[1], 'apps/temporal-worker'));
  const program = ts.createProgram(
    [...new Set(roots)].flatMap((root) => ['workflows/index.ts', 'runtime/activities.ts'].map((p) => resolve(root, worker + p))),
    { ...options, noEmit: true, rootDir: undefined, outDir: undefined }
  );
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
  return { schemaVersion: 1, forward: compare(checker, from, to), backward: compare(checker, to, from) };
}

/** Bind the comparison to both build IDs. A gap can only be accepted by naming it exactly.
 * With `messagesOnly`, `from` is the build of the YouTube computer. It serves only its
 * own queue, so its runs share nothing with other builds except messages. */
export function checkWorkerContract({ from, to, fromRoot, toRoot, accepted = [], messagesOnly = false, verify = verifyTree, compareTrees = compareWorkerTrees }) {
  verify(fromRoot, from);
  verify(toRoot, to);
  const { forward, backward } = compareTrees(fromRoot, toRoot);
  if (messagesOnly) {
    if (forward.messages.length)
      throw Object.assign(new Error('WORKER_CONTRACT_INCOMPATIBLE\n' + forward.messages.join('\n')), {
        code: 'WORKER_CONTRACT_INCOMPATIBLE',
        gaps: forward.messages,
      });
    const receipt = { schemaVersion: 1, from, to, scope: 'messages' };
    return { ...receipt, digest: createHash('sha256').update(JSON.stringify(receipt)).digest('hex') };
  }
  const open = [
    ...forward.messages.map((m) => 'message:' + m),
    ...forward.workflowTypes.map((name) => 'workflow:' + name + ':removed'),
    ...forward.activities.map((a) => 'activity:' + a.queue + '/' + a.name + ':' + a.reason),
  ];
  // A removed activity strands a waiting run, so it can never be waved through:
  // stop calling it, retire the builds that still do, then remove it. A removed
  // workflow type can be named, and the controller then proves that no open run
  // or accepted work uses it.
  const refused = open.filter(
    (gap) => (gap.startsWith('activity:') && gap.endsWith(':removed')) || !accepted.includes(gap)
  );
  if (refused.length)
    throw Object.assign(new Error('WORKER_CONTRACT_INCOMPATIBLE\n' + refused.join('\n')), {
      code: 'WORKER_CONTRACT_INCOMPATIBLE',
      gaps: refused,
    });
  assert.deepEqual([...accepted].sort(), [...open].sort(), 'An accepted contract difference no longer exists');
  const receipt = {
    schemaVersion: 1,
    from,
    to,
    checked: forward.checked,
    accepted: [...accepted].sort(),
    removedWorkflowTypes: forward.workflowTypes,
    backward,
  };
  return { ...receipt, digest: createHash('sha256').update(JSON.stringify(receipt)).digest('hex') };
}
