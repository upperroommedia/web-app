// Reads the evidence that a full application validation leaves on GitHub. It loads no
// packages, so that CI can use it before anything is installed.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { applicationStages } from './validate-application.mjs';

const fail = () => { throw new Error('CLOUD_RUN_PREPARATION_EVIDENCE_UNCONFIRMED'); };
const sha = value => createHash('sha256').update(value).digest('hex');

/** Fixed repository only. The live release entry never accepts an injected GitHub reader. */
export function readPreparationGithub(path) {
  if (!/^\/actions\/runs\/[1-9][0-9]*\/artifacts\?name=application-validation-[1-9][0-9]*-[1-9][0-9]*$/.test(path) &&
      path !== '/actions/workflows/temporal-application-validation.yml' && !/^\/(?:actions\/(?:runs\/[1-9][0-9]*|artifacts\/[1-9][0-9]*(?:\/zip)?)|git\/commits\/[a-f0-9]{40})$/.test(path)) fail();
  try {
    const archive = path.endsWith('/zip');
    const output = execFileSync('gh', ['api', `repos/upperroommedia/web-app${path}`], {
      encoding: archive ? undefined : 'utf8', timeout: 60000,
      maxBuffer: archive ? 32 * 1024 * 1024 : 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return archive ? output : JSON.parse(output);
  } catch { return fail(); }
}

export function fullApplicationSource(zip) {
  const summaries = JSON.parse(execFileSync('python3', ['-c', `
import io,json,zipfile,sys
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
if len(z.infolist())>16: raise ValueError('archive bound')
result={}
for expected in ['application-summary.json','temporal-worker-summary.json']:
 entries=[i for i in z.infolist() if i.filename.split('/')[-1]==expected]
 if len(entries)!=1 or entries[0].file_size>4194304: raise ValueError('summary bound')
 result[expected]=json.loads(z.read(entries[0]))
print(json.dumps(result))
`], { input: zip, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }));
  const application = summaries['application-summary.json'], worker = summaries['temporal-worker-summary.json'];
  const stages = applicationStages();
  if (application.schemaVersion !== 1 || application.passed !== true ||
      !/^[a-f0-9]{40}$/.test(application.source?.commit ?? '') ||
      !/^[a-f0-9]{40}$/.test(application.source?.tree ?? '') || application.source?.trackedDiffSha256 !== sha('') ||
      !Array.isArray(application.stages) || application.stages.length !== stages.length ||
      application.stages.some((stage, i) => stage.id !== stages[i]?.id || stage.status !== 'passed' ||
        !Array.isArray(stage.commands) || stage.commands.length !== stages[i].commands.length ||
        stage.commands.some(command => command.code !== 0 || command.signal !== null)) ||
      worker.schemaVersion !== 1 || worker.passed !== true || !Array.isArray(worker.filters) || worker.filters.length ||
      !Array.isArray(worker.suites) || worker.suites.length < 48 ||
      worker.suites.some(suite => suite.status !== 'passed' || suite.exitCode !== 0)) fail();
  return application.source;
}

// Status-only consumers must distinguish a complete validation from the green
// required check on prose-only PRs. Bind to the latest attempt and exact tree.
export async function readFullApplicationRun(id, commit, github = readPreparationGithub) {
  if (!Number.isSafeInteger(id) || id < 1 || !/^[a-f0-9]{40}$/.test(commit)) fail();
  const workflow = await github('/actions/workflows/temporal-application-validation.yml');
  const run = await github(`/actions/runs/${id}`);
  if (run.id !== id || !Number.isSafeInteger(workflow.id) || run.workflow_id !== workflow.id ||
      run.path !== '.github/workflows/temporal-application-validation.yml' ||
      run.repository?.full_name !== 'upperroommedia/web-app' || run.head_sha !== commit ||
      run.status !== 'completed' || run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) fail();
  const name = `application-validation-${id}-${run.run_attempt}`;
  const list = await github(`/actions/runs/${id}/artifacts?name=${name}`);
  if (list?.total_count !== 1 || list.artifacts?.length !== 1) fail();
  const [artifact] = list.artifacts;
  if (!Number.isSafeInteger(artifact.id) || artifact.id < 1 || artifact.name !== name ||
      artifact.expired !== false || artifact.workflow_run?.id !== id || artifact.workflow_run?.head_sha !== commit ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '')) fail();
  const zip = await github(`/actions/artifacts/${artifact.id}/zip`);
  if (!Buffer.isBuffer(zip) || zip.length > 32 * 1024 * 1024 || 'sha256:' + sha(zip) !== artifact.digest) fail();
  const source = fullApplicationSource(zip);
  const head = await github(`/git/commits/${commit}`);
  if (head.sha !== commit || head.tree?.sha !== source.tree) fail();
  if (source.commit !== commit) {
    const merge = await github(`/git/commits/${source.commit}`);
    if (merge.sha !== source.commit || merge.tree?.sha !== source.tree ||
        merge.parents?.length !== 2 || merge.parents[1]?.sha !== commit) fail();
  }
  return run;
}
