// Run: node --test .claude/hooks/guard-bash.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("./guard-bash.mjs", import.meta.url));

function run(command, branch = "develop") {
  const r = spawnSync("node", [HOOK], {
    input: JSON.stringify({ tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, GUARD_BRANCH: branch },
  });
  return r.status;
}

const allowed = [
  "git push origin develop",
  "git push -u origin develop",
  "git push origin develop:develop",
  "git push origin develop 2>&1 | tail -3",
  "git status && git log",
  "npm run deploy:staging",
  "npm run db:staging:migrate",
  "npx wrangler d1 migrations apply task-manager-db-eu --local",
  "npx wrangler d1 migrations apply task-manager-db-staging --remote --env staging",
  "npm run admin -- stats --local",
  "gh pr list",
];

const blocked = [
  "git push",
  "git push origin master",
  "git push origin develop --force",
  "git push origin develop master",
  "git push --tags",
  "git push origin v1.16.0",
  "git push origin release/v1.16.0",
  "cd x && git push origin master",
  "bash -c 'git push origin master'",
  "powershell -Command \"git push origin master\"",
  "npm run deploy",
  "npm run db:remote",
  "npx wrangler deploy",
  "npx wrangler secret put X --env staging",
  "npx wrangler d1 migrations apply task-manager-db-eu --remote",
  "npx wrangler d1 execute task-manager-db-staging --remote",
  "npm run admin -- stats --prod",
  "npm run admin -- stats --staging",
  "gh release create v1.16.0",
];

for (const c of allowed) test(`allows: ${c}`, () => assert.equal(run(c), 0));
for (const c of blocked) test(`blocks: ${c}`, () => assert.equal(run(c), 2));

test("staging deploy blocked off develop", () => {
  assert.equal(run("npm run deploy:staging", "feature/x"), 2);
  assert.equal(run("npm run db:staging:migrate", "master"), 2);
});
