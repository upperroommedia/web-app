// The few GitHub reads and the one write that a release needs, with the job's own token.
export const REPOSITORY = 'upperroommedia/web-app';

export function github({ token = process.env.GH_TOKEN, request = fetch } = {}) {
  return async (path, body) => {
    const response = await request(`https://api.github.com/repos/${REPOSITORY}/${path}`, {
      method: body ? 'POST' : 'GET',
      signal: AbortSignal.timeout(60_000),
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split('?')[0]}`);
    return response.json();
  };
}
