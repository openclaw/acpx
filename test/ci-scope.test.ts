import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const guide = ".agents/skills/autoreview/SKILL.md";
const runtime = "src/cli.ts";
const scopes = {
  guide: { docs_only: "false", docs_changed: "false", autoreview_guide_only: "true" },
  runtime: { docs_only: "false", docs_changed: "false", autoreview_guide_only: "false" },
  docs: { docs_only: "true", docs_changed: "true", autoreview_guide_only: "false" },
  full: { docs_only: "false", docs_changed: "true", autoreview_guide_only: "false" },
};

type File = { content: string; mode?: string } | null;

function scopeScript(): string {
  const lines = readFileSync(".github/workflows/ci.yml", "utf8").split(/\r?\n/u);
  const step = "      - name: Detect changed scope";
  const start = lines.indexOf(step);
  const end = lines.indexOf("  format:", start);
  const body = lines.indexOf("        run: |", start);
  assert.equal(lines.filter((line) => line === step).length, 1);
  assert.ok(body > start && end > body, "scope logic must stay in the scoped workflow step");
  return lines
    .slice(body + 1, end)
    .map((line) => {
      assert.ok(
        line === "" || line.startsWith("          "),
        "unexpected field outside the scope script",
      );
      return line.slice(10);
    })
    .join("\n");
}

test(
  "CI scope only skips ACPX runtime checks for a verified forwarding guide edit",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), "acpx-ci-scope-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      TMPDIR: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    const script = scopeScript();
    const git = (args: string[], input?: string) => {
      const result = spawnSync("/usr/bin/git", args, { cwd, env, input, encoding: "utf8" });
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };

    git(["init", "-q", "-b", "main"]);
    const tree = (files: Record<string, File>, base?: string) => {
      git(base ? ["read-tree", base] : ["read-tree", "--empty"]);
      for (const [name, file] of Object.entries(files)) {
        if (file === null) {
          git(["update-index", "--force-remove", "--", name]);
        } else {
          const hash = git(["hash-object", "-w", "--stdin"], file.content);
          git(["update-index", "--add", "--cacheinfo", file.mode ?? "100644", hash, name]);
        }
      }
      return git(["write-tree"]);
    };
    const commit = (gitTree: string, ...parents: string[]) =>
      git(["commit-tree", gitTree, ...parents.flatMap((parent) => ["-p", parent])], "fixture\n");
    const base = commit(
      tree({
        [guide]: { content: "forwarding guide\n" },
        [runtime]: { content: "runtime\n" },
        "README.md": { content: "docs\n" },
      }),
    );
    const guideEdit = { [guide]: { content: "updated forwarding guide\n" } };
    const makePR = (files: Record<string, File>, mergesInto = base, branchesFrom = mergesInto) => {
      const head = commit(tree(files, branchesFrom), branchesFrom);
      const merge = commit(tree(files, mergesInto), mergesInto, head);
      return { base: mergesInto, head, merge };
    };
    const check = (
      name: string,
      pr: ReturnType<typeof makePR>,
      expected: keyof typeof scopes,
      overrides: NodeJS.ProcessEnv = {},
    ) => {
      git(["update-ref", "refs/heads/main", pr.merge]);
      const output = path.join(cwd, "output");
      writeFileSync(output, "");
      const result = spawnSync("/bin/bash", ["-s"], {
        cwd,
        encoding: "utf8",
        input: script,
        env: {
          ...env,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_SHA: pr.merge,
          GITHUB_REF: "refs/pull/42/merge",
          GITHUB_BASE_REF: "main",
          GITHUB_REPOSITORY: "openclaw/acpx",
          GITHUB_OUTPUT: output,
          BASE_SHA: pr.base,
          PR_HEAD_SHA: pr.head,
          PR_NUMBER: "42",
          PR_BASE_REPOSITORY: "openclaw/acpx",
          ...overrides,
        },
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      const actual = Object.fromEntries(
        readFileSync(output, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => line.split("=")),
      );
      assert.deepEqual(actual, scopes[expected], name);
    };

    const guidePR = makePR(guideEdit);
    const advancedBase = commit(tree({ [runtime]: { content: "new base runtime\n" } }, base), base);
    check("exact guide", guidePR, "guide");
    check("guide PR behind its current base", makePR(guideEdit, advancedBase, base), "guide");
    check("ordinary documentation", makePR({ "docs/guide.md": { content: "new\n" } }), "docs");
    check(
      "mixed docs and runtime",
      makePR({ "README.md": { content: "new\n" }, [runtime]: null }),
      "full",
    );
    check(
      "guide and runtime",
      makePR({ ...guideEdit, [runtime]: { content: "new runtime\n" } }),
      "runtime",
    );
    check(
      "guide and other docs",
      makePR({ ...guideEdit, "README.md": { content: "new docs\n" } }),
      "full",
    );
    check(
      "new product skill",
      makePR({ "skills/acpx/SKILL.md": { content: "product skill\n" } }),
      "runtime",
    );
    check(
      "other repository skill",
      makePR({ ".agents/skills/crabbox/SKILL.md": { content: "other\n" } }),
      "runtime",
    );
    check(
      "guide addition",
      makePR(guideEdit, commit(tree({ [guide]: null }, base), base)),
      "runtime",
    );
    check("guide deletion", makePR({ [guide]: null }), "runtime");
    check(
      "guide rename",
      makePR({ [guide]: null, "docs/renamed.md": { content: "forwarding guide\n" } }),
      "full",
    );
    check(
      "guide executable",
      makePR({ [guide]: { content: "forwarding guide\n", mode: "100755" } }),
      "runtime",
    );
    check(
      "guide symlink",
      makePR({ [guide]: { content: "../../other.md", mode: "120000" } }),
      "runtime",
    );
    check(
      "similar path",
      makePR({ [`${guide}\nextra`]: { content: "different file\n" } }),
      "runtime",
    );
    check("empty diff", makePR({}), "full");
    check(
      "extra change in the merge tree",
      {
        ...guidePR,
        merge: commit(tree({ ...guideEdit, [runtime]: null }, base), base, guidePR.head),
      },
      "runtime",
    );
    check("push of guide", guidePR, "runtime", { GITHUB_EVENT_NAME: "push" });
    const docsHead = makePR({ "README.md": { content: "new docs\n" } }).head;
    const docsPush = { base, head: docsHead, merge: docsHead };
    check("ordinary docs push", docsPush, "docs", { GITHUB_EVENT_NAME: "push" });
    check(
      "rewritten push also removes the previous runtime edit",
      {
        ...docsPush,
        base: advancedBase,
      },
      "full",
      { GITHUB_EVENT_NAME: "push" },
    );
    check("manual recovery", guidePR, "full", { GITHUB_EVENT_NAME: "workflow_dispatch" });
    for (const [key, value] of Object.entries({
      BASE_SHA: "1".repeat(40),
      GITHUB_SHA: guidePR.head,
      GITHUB_REF: "refs/pull/8/merge",
      GITHUB_BASE_REF: "other",
      PR_HEAD_SHA: "",
      PR_NUMBER: "",
      PR_BASE_REPOSITORY: "other/acpx",
    })) {
      check(`unverified ${key}`, guidePR, "full", { [key]: value });
    }

    const bin = path.join(cwd, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = "diff" ]; then',
        '  /usr/bin/git "$@"',
        "  exit 2",
        "fi",
        'exec /usr/bin/git "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    check("failed diff emits a complete-looking guide record", guidePR, "full", {
      PATH: `${bin}:${env.PATH}`,
    });
  },
);
