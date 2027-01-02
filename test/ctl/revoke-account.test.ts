import { spawnSync } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { planRevoke } from "../../tools/ctl/plan.js";
import { rawCfg, tmp } from "./helpers.js";

const plan = planRevoke(parseConfig(rawCfg({ people: [{ name: "cy", isolation: "unix-account", unixAccount: "svc-cy" }] })), "cy");
const command = (id: string) => plan.steps.find((step) => step.id === `cy.${id}`)?.command ?? [];

/** The step's real binary and arguments, on a temporary spool, for the user running the tests. Never on /var/spool. */
const onSpool = (id: string, spool: string) => {
  const [bin, ...args] = command(id).map((arg) => arg.replace("/var/spool", spool).replace(/svc-cy/g, userInfo().username));
  expect(args.join(" ")).not.toContain("/var/spool");
  return spawnSync(bin!, args, { encoding: "utf8" }).status;
};

const put = async (path: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "synthetic\n");
};
const exists = (path: string) => access(path).then(() => true, () => false);

describe("revoking a person with their own account ends what would run or log in later", () => {
  it("expires the account, turns linger off after ending its processes, then removes what it scheduled", () => {
    expect(command("lock-account")).toEqual(["usermod", "--lock", "--expiredate", "1970-01-02", "svc-cy"]);
    expect(command("disable-linger")).toEqual(["loginctl", "disable-linger", "svc-cy"]);
    const ids = plan.steps.map((step) => step.id.slice("cy.".length));
    expect(ids.slice(2, -1)).toEqual(["lock-account", "terminate", "disable-linger", "remove-crontab", "remove-at-jobs", "remove-password-backup"]);
    for (const step of plan.steps.filter((s) => s.kind !== "manual")) expect(step.privileged, step.id).toBe(true);
  });

  it("succeeds on a host without cron or at", async () => {
    const spool = join(await tmp(), "spool");
    await mkdir(spool);
    expect(onSpool("remove-crontab", spool)).toBe(0);
    expect(onSpool("remove-at-jobs", spool)).toBe(0);
  });

  it("removes the crontab and the at jobs in the usual spool directories, and nothing else", async () => {
    const spool = await tmp();
    const user = userInfo().username;
    const crontabs = [`cron/crontabs/${user}`, `cron/${user}`].map((p) => join(spool, p));
    const jobs = ["cron/atjobs/a0000101", "at/a0000102", "atd/a0000103", "atjobs/a0000104"].map((p) => join(spool, p));
    const other = join(spool, "mail", user);
    for (const path of [...crontabs, ...jobs, other]) await put(path);
    expect(onSpool("remove-crontab", spool)).toBe(0);
    for (const path of crontabs) expect(await exists(path), path).toBe(false);
    expect(onSpool("remove-at-jobs", spool)).toBe(0);
    for (const path of jobs) expect(await exists(path), path).toBe(false);
    expect(await exists(other)).toBe(true);
  });

  it("warns about what is left and how to reverse the expiry", () => {
    expect(plan.warnings[0]).toMatch(/SSH keys and its other user units/);
    const note = plan.steps.at(-1)?.description ?? "";
    for (const text of ["/home/svc-cy/.ssh/authorized_keys", "/home/svc-cy/.config/systemd/user", 'usermod --expiredate "" svc-cy', "loginctl enable-linger svc-cy"]) {
      expect(note).toContain(text);
    }
  });
});
