import "mocha";
import { expect } from "chai";
import { isFullBackupFile } from "../../../src/fullBackup/pending.js";

describe("fullBackup / pending", () => {
  describe("isFullBackupFile", () => {
    it("recognises a full backup wherever it is stored", () => {
      expect(isFullBackupFile("/usr/src/app/DNCORE/tmp/dappnode-backup-2026-12-17T10-00-00Z-a1b2.dnbackup")).to.equal(
        true
      );
      expect(isFullBackupFile("dappnode-backup-2026-12-17T10-00-00Z-a1b2.dnbackup")).to.equal(true);
    });

    it("rejects other files sent through the same download route", () => {
      expect(isFullBackupFile("/usr/src/app/DNCORE/tmp/geth_backup.tar.xz")).to.equal(false);
      expect(isFullBackupFile("/usr/src/app/DNCORE/tmp/dappnode-backup.dnbackup.part")).to.equal(false);
      expect(isFullBackupFile("/some/dir.dnbackup/other.txt")).to.equal(false);
      expect(isFullBackupFile("")).to.equal(false);
    });
  });
});
