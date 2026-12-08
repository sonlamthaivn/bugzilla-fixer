import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createUploads, isStoredImage } from "../server/storage.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

test("storage: a pasted image is what its name says: content hash and sniffed type", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bugzilla-fixer-storage-"));
  try {
    const uploads = createUploads(tmp);
    const { name } = uploads.save(PNG);
    const file = path.join(uploads.dir, name);
    assert.equal(isStoredImage(file), true);
    const copy = path.join(tmp, "copy-" + name);
    fs.copyFileSync(file, copy);
    assert.equal(isStoredImage(copy), false, "a name that is not a hash");
    const other = path.join(tmp, name);
    fs.writeFileSync(other, Buffer.concat([PNG, Buffer.from("more")]));
    assert.equal(isStoredImage(other), false, "the content changed");
    const renamed = path.join(tmp, name.replace(".png", ".gif"));
    fs.copyFileSync(file, renamed);
    assert.equal(isStoredImage(renamed), false, "the type does not match");
    assert.equal(isStoredImage(path.join(tmp, "nothing.png")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});