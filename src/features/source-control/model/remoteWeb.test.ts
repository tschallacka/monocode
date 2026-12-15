import { describe, expect, it } from "vitest";
import {
  branchWebUrl,
  mergeRequestNoun,
  newMergeRequestUrl,
  remoteWeb,
} from "./remoteWeb";

describe("remoteWeb", () => {
  it.each([
    ["git@github.com:acme/app.git", "github", "GitHub", "https://github.com/acme/app"],
    ["https://github.com/acme/app", "github", "GitHub", "https://github.com/acme/app"],
    [
      "https://user:secret@github.com/acme/app.git",
      "github",
      "GitHub",
      "https://github.com/acme/app",
    ],
    [
      "git@git.emico.io:clients/shop.git",
      "gitlab",
      "git.emico.io",
      "https://git.emico.io/clients/shop",
    ],
    [
      "ssh://git@git.example.com:2222/group/sub/repo.git",
      "gitlab",
      "git.example.com",
      "https://git.example.com/group/sub/repo",
    ],
    [
      "https://gitlab.example.com:8443/group/repo.git",
      "gitlab",
      "GitLab",
      "https://gitlab.example.com:8443/group/repo",
    ],
    ["http://git.local/team/repo", "gitlab", "git.local", "http://git.local/team/repo"],
    [
      "git@bitbucket.org:team/repo.git",
      "bitbucket",
      "Bitbucket",
      "https://bitbucket.org/team/repo",
    ],
    [
      "git@ssh.dev.azure.com:v3/org/project/repo",
      "azure",
      "Azure DevOps",
      "https://dev.azure.com/org/project/_git/repo",
    ],
    [
      "https://org@dev.azure.com/org/project/_git/repo",
      "azure",
      "Azure DevOps",
      "https://dev.azure.com/org/project/_git/repo",
    ],
  ])("reads %s", (url, provider, name, base) => {
    expect(remoteWeb(url)).toEqual({ provider, name, base });
  });

  it.each(["", "/srv/git/repo.git", "file:///srv/git/repo.git", "not a url"])(
    "has no web page for %j",
    (url) => {
      expect(remoteWeb(url)).toBeNull();
    },
  );
});

describe("branch and merge request links", () => {
  const gitlab = remoteWeb("git@git.emico.io:clients/shop.git")!;
  const github = remoteWeb("git@github.com:acme/app.git")!;
  const branch = "ASANA-12/wädden #1";

  it("keeps the slashes of a branch and encodes the rest", () => {
    expect(branchWebUrl(gitlab, "feature/x y")).toBe(
      "https://git.emico.io/clients/shop/-/tree/feature/x%20y",
    );
    expect(branchWebUrl(github, branch)).toBe(
      "https://github.com/acme/app/tree/ASANA-12/w%C3%A4dden%20%231",
    );
  });

  it("starts a merge request on GitLab and a pull request elsewhere", () => {
    expect(newMergeRequestUrl(gitlab, "feature/x")).toBe(
      "https://git.emico.io/clients/shop/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fx",
    );
    expect(newMergeRequestUrl(github, "feature/x")).toBe(
      "https://github.com/acme/app/compare/feature/x?expand=1",
    );
    expect(mergeRequestNoun(gitlab)).toBe("merge request");
    expect(mergeRequestNoun(github)).toBe("pull request");
  });
});
