import crypto from "crypto";
import fs from "fs";

/**
 * Replace a file in one step: a crash, a power cut or a full disk leaves
 * either the old content or the new one, never an empty or cut file.
 * Only for files whose parent directory is mounted: a file that is itself a
 * docker bind mount cannot be renamed over.
 */
export function writeFileAtomic(filepath: string, data: string): void {
  // Write through a symlink, as a plain write does, instead of replacing it
  const target = fs.existsSync(filepath) ? fs.realpathSync(filepath) : filepath;
  const previous = fs.statSync(target, { throwIfNoEntry: false });
  // Unique, so two processes writing the same file cannot mix their content
  const tmp = `${target}.${crypto.randomBytes(4).toString("hex")}.tmp`;

  try {
    const fd = fs.openSync(tmp, "wx", previous?.mode);
    try {
      if (previous) keepOwnerAndMode(fd, previous);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function keepOwnerAndMode(fd: number, previous: fs.Stats): void {
  const { uid, gid } = fs.fstatSync(fd);
  if (uid !== previous.uid || gid !== previous.gid) fs.fchownSync(fd, previous.uid, previous.gid);
  // After the chown, which can clear mode bits
  fs.fchmodSync(fd, previous.mode);
}
