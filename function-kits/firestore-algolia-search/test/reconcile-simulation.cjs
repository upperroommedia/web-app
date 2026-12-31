'use strict';
// Runs the real reconcile() against a tiny Firestore and Algolia, trying every
// order in which their steps can interleave. Not a test file by itself.

const settle = () => new Promise((resolve) => setImmediate(resolve));
const snapshot = (id, version) => ({
  id,
  exists: version !== undefined,
  version,
  updateTime: version === undefined ? undefined : { isEqual: (other) => other?.version === version, version },
});

/** One schedule. `choose(labels, state)` picks which enabled step happens next, or returns -1 to
 * stop because an identical state was already explored. */
async function play(reconcile, scenario, choose) {
  const notes = { crashedAt: [], wroteSinceLate: undefined };
  const docs = new Map(Object.entries(scenario.initial ?? {}));
  const index = new Map(Object.entries(scenario.indexed ?? scenario.initial ?? {}));
  const accepted = [],
    late = [],
    turns = [],
    trace = [];
  let clock = 100,
    crashes = scenario.crashes ?? 0,
    timeouts = scenario.timeouts ?? 0,
    runs = 0,
    nextTask = 0;
  const changes = [...(scenario.changes ?? [])];

  function start(ids, job = {}) {
    // What a run does next depends only on its IDs and the answers it has had, so `seen` is its state.
    const run = { name: `run${++runs}`, ids, seen: [], job };
    const turn = (label, act, ready = () => true) =>
      new Promise((resolve) =>
        turns.push({
          run,
          label: `${run.name} ${label}`,
          ready,
          act: () => {
            const answer = act();
            run.seen.push(label, ...(Array.isArray(answer) ? answer.map((doc) => doc.version ?? 'none') : []));
            resolve(answer);
          },
        })
      );
    const post = (operations) => ({
      task: ++nextTask,
      applied: false,
      operations,
      run: run.name,
      apply() {
        for (const { action, body } of operations) {
          if (action === 'addObject') index.set(body.objectID, body.version);
          else index.delete(body.objectID);
        }
        this.applied = true;
      },
    });
    run.timedOut = (operations) => {
      late.push(post(operations));
    };
    const io = {
      run: runs,
      job, // What a queued job has saved, and so still knows on its next attempt.
      read: (list) => turn('read', () => list.map((id) => snapshot(id, docs.get(id)))),
      extract: async (doc) => ({ objectID: doc.id, version: doc.version }),
      write: (operations) => {
        run.operations = operations;
        return turn('write', () => {
          const write = post(operations);
          accepted.push(write);
          if (notes.wroteSinceLate === false) notes.wroteSinceLate = true;
          return write.task;
        });
      },
      waitPublished: (task) =>
        turn(
          'published',
          () => {},
          () => accepted.find((write) => write.task === task).applied
        ),
    };
    // Every failure is retried with the same IDs. That is the caller's half of the contract.
    reconcile(ids, io).catch(() => start(ids, job));
  }
  const stale = () => [...new Set([...docs.keys(), ...index.keys()])].filter((id) => docs.get(id) !== index.get(id));

  if (scenario.rebuild) start(scenario.rebuild);
  await settle();
  let staleWithoutLate;
  for (let step = 0; ; step++) {
    if (step > 400) throw new Error(`Schedule does not finish: ${trace.slice(-20).join(', ')}`);
    const enabled = [];
    if (changes.length)
      enabled.push([
        `${changes[0][0]} ${changes[0][1]}`,
        () => {
          const [kind, id] = changes.shift();
          if (kind === 'delete') docs.delete(id);
          else docs.set(id, ++clock);
          start([id]);
        },
      ]);
    for (const turn of turns) {
      const leave = () => turns.splice(turns.indexOf(turn), 1);
      if (turn.ready())
        enabled.push([
          turn.label,
          () => {
            leave();
            turn.act();
          },
        ]);
      if (crashes)
        enabled.push([
          `crash at ${turn.label}`,
          () => {
            crashes--;
            notes.crashedAt.push(turn.label);
            leave();
            start(turn.run.ids, turn.run.job);
          },
        ]);
      if (timeouts && turn.label.endsWith(' write'))
        enabled.push([
          `timeout at ${turn.label}`,
          () => {
            // No answer. The request may still be on its way, so it can land at any later time.
            timeouts--;
            leave();
            turn.run.timedOut(turn.run.operations);
            start(turn.run.ids, turn.run.job);
          },
        ]);
    }
    const waiting = accepted.filter((write) => !write.applied);
    // "fifo" applies accepted writes in the order Algolia accepted them. "any" assumes no order at all.
    for (const write of scenario.order === 'fifo' ? waiting.slice(0, 1) : waiting)
      enabled.push([`apply ${write.task}`, () => write.apply()]);
    // Everything else has finished and the unanswered request has still not arrived. It may never.
    if (!enabled.length && late.length) staleWithoutLate = stale();
    for (const write of late)
      enabled.push([
        `late ${write.task} arrives`,
        () => {
          late.splice(late.indexOf(write), 1);
          accepted.push(write);
          notes.wroteSinceLate = false;
        },
      ]);
    if (!enabled.length) break;
    const pick = choose(
      enabled.map(([name]) => name),
      () =>
        JSON.stringify([
          [...docs].sort(),
          [...index].sort(),
          changes.length,
          crashes,
          timeouts,
          notes,
          staleWithoutLate,
          waiting.map((write) => [write.run, write.operations]),
          late.map((write) => write.operations),
          turns
            .map((turn) => [turn.label, turn.ready(), turn.run.ids, turn.run.seen, turn.run.job])
            .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
        ])
    );
    if (pick < 0) return;
    const [label, act] = enabled[pick];
    trace.push(label);
    act();
    await settle();
  }
  return { trace, notes, staleWithoutLate, stale: stale() };
}

function record(report, result) {
  report.schedules++;
  if (result.stale.length) report.stale.push(result);
  if (result.staleWithoutLate?.length) report.staleWithoutLate.push(result);
}

/** Depth-first over every reachable state. `complete` is false only if `limit` was reached first. */
async function explore(reconcile, scenario, limit = 100000) {
  const report = { schedules: 0, states: 0, complete: false, stale: [], staleWithoutLate: [] },
    visited = new Set();
  let prefix = [];
  for (let plays = 0; plays < limit; plays++) {
    const path = [];
    const result = await play(reconcile, scenario, (labels, state) => {
      if (path.length >= prefix.length) {
        const key = state();
        if (visited.has(key)) return -1;
        visited.add(key);
      }
      const choice = prefix[path.length] ?? 0;
      path.push([choice, labels.length]);
      return choice;
    });
    if (result) record(report, result);
    while (path.length && path.at(-1)[0] + 1 >= path.at(-1)[1]) path.pop();
    report.states = visited.size;
    if (!path.length) {
      report.complete = true;
      return report;
    }
    prefix = path.map(([choice]) => choice);
    prefix[prefix.length - 1]++;
  }
  return report;
}

/** Seeded random schedules, for scenarios with too many orders to try them all. */
async function sample(reconcile, scenario, count, seed = 1) {
  const report = { schedules: 0, stale: [], staleWithoutLate: [] };
  let state = seed;
  const random = (size) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
  while (report.schedules < count) record(report, await play(reconcile, scenario, (labels) => random(labels.length)));
  return report;
}
module.exports = { explore, sample };
