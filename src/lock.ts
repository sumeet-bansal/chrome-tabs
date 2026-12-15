/**
 * One process at a time per lock file: the file holds the holder's pid. A lock left by a
 * dead process, or by a live process that `isHolder` says is not the program that took the
 * lock (a recycled pid), is taken over.
 */
import fs from "node:fs";
import path from "node:path";

export type Lock = { acquired: true; release: () => void } | { acquired: false; holderPid: number };

export function acquireLock(file: string, isHolder: (pid: number) => boolean = () => true): Lock {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      return {
        acquired: true,
        release: () => {
          if (readPid(file) === process.pid) fs.rmSync(file, { force: true });
        },
      };
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
      const holderPid = readPid(file);
      if (holderPid !== undefined && isAlive(holderPid) && isHolder(holderPid))
        return { acquired: false, holderPid };
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error(`Could not acquire the lock at ${file}`);
}

/** The command line of a running process, or undefined when it can't be read. */
export function commandOf(pid: number): string | undefined {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]);
  const command = result.stdout.toString().trim();
  return result.exitCode === 0 && command ? command : undefined;
}

function readPid(file: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}
