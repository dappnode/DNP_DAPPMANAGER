import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../hostScripts/detect_fs.sh");

describe("hostScripts > detect_fs.sh", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "detect-fs-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function stub(name: string, body: string): void {
    fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }

  /** Runs the script on a host with these file systems, given as "<device> <mountpoint>" */
  function detect(
    fileSystems: string[],
    disks: Record<string, { parent?: string; vendor?: string; model?: string }>
  ): Record<string, string>[] {
    const lines = fileSystems.map((fileSystem) => {
      const [device, mountpoint] = fileSystem.split(" ");
      return `${device} ext4 1000 200 800 20% ${mountpoint}`;
    });
    fs.writeFileSync(
      path.join(dir, "df.txt"),
      ["Filesystem Type 1-blocks Used Avail Use% Mounted", ...lines, ""].join("\n")
    );
    stub("df", `cat "${dir}/df.txt"`);
    // lsblk -dno <column> <device> reads the file <device>.<column>, and fails for an unknown device
    for (const [device, { parent = "", vendor = "", model = "" }] of Object.entries(disks))
      for (const [column, value] of Object.entries({ PKNAME: parent, VENDOR: vendor, MODEL: model }))
        fs.writeFileSync(path.join(dir, `${path.basename(device)}.${column}`), value + "\n");
    stub("lsblk", `[ "$1" = -dno ] && cat "${dir}/$(basename "$3").$2"`);

    const { status, stdout } = spawnSync("/bin/bash", [scriptPath], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}` }
    });
    expect(status).to.equal(0);
    return JSON.parse(stdout);
  }

  it("prints the vendor and model of the disk of a partition", () => {
    const result = detect(["/dev/nvme0n1p2 /", "/dev/sda1 /media/usb0"], {
      "/dev/sda1": { parent: "sda" },
      "/dev/sda": { vendor: "ATA     ", model: "CT500MX500SSD4  " }
    });
    expect(result).to.deep.equal([
      {
        mountpoint: "/media/usb0",
        use: "20%",
        free: "800",
        used: "200",
        total: "1000",
        vendor: "ATA",
        model: "CT500MX500SSD4"
      }
    ]);
  });

  it("prints them for a disk without partitions", () => {
    const [disk] = detect(["/dev/sdb /media/usb1"], { "/dev/sdb": { vendor: "ATA", model: "Samsung SSD 870" } });
    expect(disk).to.include({ vendor: "ATA", model: "Samsung SSD 870" });
  });

  it("leaves them empty when they are not known", () => {
    const result = detect(["/dev/mapper/vg-data /data", "/dev/sdc1 /media/usb2"], { "/dev/mapper/vg-data": {} });
    expect(result).to.have.length(2);
    for (const disk of result) expect(disk).to.include({ vendor: "", model: "" });
  });

  it("prints valid JSON whatever the vendor and model have", () => {
    const vendor = 'A"B\\';
    const model = 'Disk \\"X\\" \\x20 1 & $(id) `id` / é';
    const [disk] = detect(["/dev/sda /media/usb0"], { "/dev/sda": { vendor, model } });
    expect(disk).to.include({ vendor, model });
    const [control] = detect(["/dev/sda /media/usb0"], { "/dev/sda": { model: "a\tb\u0001c" } });
    expect(control.model).to.equal("abc");
  });
});
