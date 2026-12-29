import { closeSync, openSync, readSync } from "node:fs";

// Whether a program holds this lock file. Windows refuses to read the locked byte. Elsewhere such a lock does
// not show, and a file left by a program that has gone reads as empty.
export function locked(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return false;
  }
  try {
    readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EBUSY" || (e as NodeJS.ErrnoException).code === "EAGAIN";
  } finally {
    closeSync(fd);
  }
}
