import { useEffect, useMemo, useState } from "react";
import { AlertCircle, GitBranch, Loader } from "../../../shared/ui/icons";
import {
  SearchableSelect,
  type SearchableSelectOption,
} from "../../../shared/ui/SearchableSelect";
import {
  gitBranchCompare,
  gitBranches,
  subscribeGitChanged,
  type GitBranchCompare,
  type GitBranchInfo,
} from "../../../platform/tauri/fs";
import { CommitDiff } from "./CommitDiff";

type Props = {
  cwd: string;
  /** Branch to compare against; absent means the default branch. */
  base?: string;
  visible?: boolean;
};

/** Value of the base picker that stands for "the default branch". */
const DEFAULT_BASE = "";

/** Ref name a branch is compared by: local name, or `remote/name`. */
export function branchCompareRef(branch: GitBranchInfo): string {
  return branch.remote ? `${branch.remote}/${branch.name}` : branch.name;
}

/** What HEAD changes relative to another branch, as a pull request shows it. */
export function BranchDiff({ cwd, base: initialBase, visible = true }: Props) {
  const [base, setBase] = useState(initialBase ?? DEFAULT_BASE);
  const [compare, setCompare] = useState<GitBranchCompare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);

  useEffect(() => {
    setBase(initialBase ?? DEFAULT_BASE);
  }, [initialBase]);

  // HEAD moves with every commit, so the comparison is re-resolved on change.
  useEffect(() => {
    if (!visible || !cwd || cwd === "~") return;
    let disposed = false;
    let generation = 0;
    const run = () => {
      const current = ++generation;
      void gitBranchCompare(cwd, base || undefined)
        .then((next) => {
          if (disposed || current !== generation) return;
          setError(null);
          setCompare((previous) =>
            previous &&
            previous.head === next.head &&
            previous.mergeBase === next.mergeBase &&
            previous.baseRef === next.baseRef &&
            previous.branch === next.branch
              ? previous
              : next,
          );
        })
        .catch((caught: unknown) => {
          if (disposed || current !== generation) return;
          setCompare(null);
          setError(caught instanceof Error ? caught.message : String(caught));
        });
    };
    run();
    const unsub = subscribeGitChanged(run);
    const onFocus = () => {
      if (!document.hidden) run();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      disposed = true;
      unsub();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [base, cwd, visible]);

  useEffect(() => {
    if (!visible || !cwd || cwd === "~") return;
    let disposed = false;
    void gitBranches(cwd)
      .then((listed) => {
        if (!disposed) setBranches(listed.branches);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [cwd, visible]);

  const options = useMemo<SearchableSelectOption[]>(() => {
    const defaultLabel =
      base === DEFAULT_BASE && compare
        ? `Default branch (${compare.baseRef})`
        : "Default branch";
    const seen = new Set<string>();
    const listed: SearchableSelectOption[] = [];
    for (const branch of branches) {
      if (branch.current) continue;
      const ref = branchCompareRef(branch);
      if (seen.has(ref)) continue;
      seen.add(ref);
      listed.push({ value: ref, label: ref });
    }
    // A base typed elsewhere (or since deleted) still shows as selected.
    if (base && !seen.has(base)) listed.unshift({ value: base, label: base });
    return [{ value: DEFAULT_BASE, label: defaultLabel }, ...listed];
  }, [base, branches, compare]);

  if (!cwd || cwd === "~") {
    return (
      <p className="grid h-full place-items-center text-[13px] text-content/45">
        No project folder
      </p>
    );
  }

  const upToDate = compare != null && compare.head === compare.mergeBase;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-stroke px-3 text-[12px] text-content/60">
        <GitBranch className="size-3.5 shrink-0" strokeWidth={1.75} />
        <span className="min-w-0 truncate text-content">
          {compare?.branch ?? "HEAD"}
        </span>
        <span className="shrink-0">compared with</span>
        <div className="min-w-0 max-w-72">
          <SearchableSelect
            label="Branch to compare with"
            value={base}
            options={options}
            onChange={setBase}
            variant="pill"
            searchPlaceholder="Search branches…"
            emptyLabel="No matching branches"
          />
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        {error ? (
          <div className="grid h-full place-items-center p-6 text-center">
            <div>
              <AlertCircle className="mx-auto mb-3 size-5 text-red-400" />
              <p className="text-[13px] text-content">
                Couldn’t compare branches
              </p>
              <p className="mt-1 text-[12px] text-content/50">{error}</p>
            </div>
          </div>
        ) : compare == null ? (
          <div className="grid h-full place-items-center text-content/40">
            <Loader className="size-4 animate-spin" strokeWidth={1.75} />
          </div>
        ) : upToDate ? (
          <p className="grid h-full place-items-center text-[13px] text-content/45">
            No commits that aren’t already on {compare.baseRef}
          </p>
        ) : (
          <CommitDiff
            cwd={cwd}
            sha={compare.head}
            base={compare.mergeBase}
            visible={visible}
          />
        )}
      </div>
    </div>
  );
}
