// The few GitHub reads and the one write that a release needs, with the job's own token.
export const REPOSITORY = 'upperroommedia/web-app';

/** Repeats a read whose connection failed. This process stands still while a part deploys, so it
 * does not notice that the server closed the connections it kept open, and the next request then
 * uses a dead one. Writes are not repeated: the first attempt may have arrived. An answer, whatever
 * its status, is never repeated. */
export function retryingReads(request = fetch, { attempts = 4, wait = 500 } = {}) {
  return async (url, options = {}) => {
    for (let attempt = 1; ; attempt++) {
      try {
        // A new time limit for every attempt.
        return await request(url, { ...options, signal: AbortSignal.timeout(60_000) });
      } catch (error) {
        const reason = [error.message, error.cause?.code ?? error.cause?.message].filter(Boolean).join(': ');
        if ((options.method ?? 'GET') !== 'GET' || attempt === attempts)
          throw new Error(`${options.method ?? 'GET'} ${new URL(url).pathname}: ${reason}`, { cause: error });
        await new Promise((resolve) => setTimeout(resolve, wait * attempt));
      }
    }
  };
}

export function github({ token = process.env.GH_TOKEN, request = fetch } = {}) {
  const send = retryingReads(request);
  return async (path, body) => {
    const response = await send(`https://api.github.com/repos/${REPOSITORY}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split('?')[0]}`);
    return response.json();
  };
}
