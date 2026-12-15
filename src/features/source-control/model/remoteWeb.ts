/** Web pages for a git remote: the repository, a branch, a new merge request. */

export type RemoteProvider = "github" | "gitlab" | "bitbucket" | "azure";

export type RemoteWeb = {
  provider: RemoteProvider;
  /** What to call the site in a menu: "GitHub", or the host itself. */
  name: string;
  /** The repository's web address, without a trailing slash. */
  base: string;
};

const URL_PROTOCOLS = new Set([
  "http:",
  "https:",
  "ssh:",
  "git:",
  "git+ssh:",
  "ssh+git:",
]);

/**
 * The repository's web address for a remote URL in any of git's forms:
 * `git@host:group/repo.git`, `ssh://git@host:2222/group/repo.git`, or
 * `https://user:token@host/group/repo.git`. Credentials and SSH ports are
 * dropped. A host that is not GitHub, Bitbucket or Azure DevOps is taken to
 * be a GitLab, the common self-hosted case.
 */
export function remoteWeb(url: string): RemoteWeb | null {
  const raw = url.trim();
  let host: string;
  let path: string;
  let scheme = "https";
  const scp = raw.includes("://")
    ? null
    : /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (!URL_PROTOCOLS.has(parsed.protocol)) return null;
    const web = parsed.protocol === "http:" || parsed.protocol === "https:";
    if (parsed.protocol === "http:") scheme = "http";
    // An SSH port is not where the web server listens; an HTTP(S) one is.
    host = web && parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    path = decodeURIComponent(parsed.pathname);
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (!host || !path) return null;
  const bare = host.toLowerCase().replace(/:\d+$/, "");

  if (bare === "ssh.dev.azure.com" || bare === "vs-ssh.visualstudio.com") {
    const [version, org, project, repo] = path.split("/");
    if (version !== "v3" || !org || !project || !repo) return null;
    return {
      provider: "azure",
      name: "Azure DevOps",
      base: `https://dev.azure.com/${org}/${project}/_git/${repo}`,
    };
  }
  if (bare === "dev.azure.com" || bare.endsWith(".visualstudio.com")) {
    return {
      provider: "azure",
      name: "Azure DevOps",
      base: `${scheme}://${host}/${path}`,
    };
  }
  const base = `${scheme}://${host}/${path}`;
  if (bare === "github.com" || bare.startsWith("github."))
    return { provider: "github", name: "GitHub", base };
  if (bare === "bitbucket.org")
    return { provider: "bitbucket", name: "Bitbucket", base };
  return {
    provider: "gitlab",
    name: bare === "gitlab.com" || bare.startsWith("gitlab.") ? "GitLab" : host,
    base,
  };
}

/** Each path segment encoded, the slashes of `feature/x` kept. */
function branchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/** The branch's page on the remote's site. */
export function branchWebUrl(web: RemoteWeb, branch: string): string {
  switch (web.provider) {
    case "github":
      return `${web.base}/tree/${branchPath(branch)}`;
    case "bitbucket":
      return `${web.base}/src/${branchPath(branch)}`;
    case "azure":
      return `${web.base}?version=GB${encodeURIComponent(branch)}`;
    case "gitlab":
      return `${web.base}/-/tree/${branchPath(branch)}`;
  }
}

/** The page that starts a merge or pull request from the branch. */
export function newMergeRequestUrl(web: RemoteWeb, branch: string): string {
  const name = encodeURIComponent(branch);
  switch (web.provider) {
    case "github":
      return `${web.base}/compare/${branchPath(branch)}?expand=1`;
    case "bitbucket":
      return `${web.base}/pull-requests/new?source=${name}`;
    case "azure":
      return `${web.base}/pullrequestcreate?sourceRef=${name}`;
    case "gitlab":
      return `${web.base}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${name}`;
  }
}

/** "merge request" on GitLab, "pull request" everywhere else. */
export function mergeRequestNoun(web: RemoteWeb): string {
  return web.provider === "gitlab" ? "merge request" : "pull request";
}
