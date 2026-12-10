import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import { ATTACHMENT_ID_RE } from "../forms/formRules.js";
import { MAGIC_BYTES, VARIANTS } from "./attachmentRules.js";

// Photo files on disk, under ATTACHMENT_DIR. Never in MySQL: the attachments
// table holds only what the server needs to decide things (sizes, hashes,
// whose, which record), and the bytes stay out of every backup and query.
//
// LAYOUT
//
//   <root>/<organizationId>/<recordId>/<attachmentId>/
//       full.0.part, full.1.part, ...   chunks as they arrive
//       thumb.0.part
//       full, thumb                     the assembled, checked files
//
// One folder per RECORD, because erasing a record is the case that must not
// miss anything: a withdrawal or a duplicate removal deletes the record's
// folder, photos and half-finished uploads alike, in one call.
//
// Every write lands under a temporary name and is renamed into place, so a
// chunk file either is whole or does not exist; that is what lets "which
// chunks are here" be answered by listing the folder. Every path is built
// from ids that passed the UUID pattern and a variant from a fixed list, never
// from text a client chose, so nothing can name a path outside the root.

const PART_RE = /^(full|thumb)\.(\d{1,4})\.part$/;

function assertId(id) {
  if (typeof id !== "string" || !ATTACHMENT_ID_RE.test(id.toLowerCase())) {
    throw new Error("attachment store: not an id");
  }
}

function assertVariant(variant) {
  if (!VARIANTS.includes(variant)) throw new Error("attachment store: not a variant");
}

/**
 * @param {string} root  ATTACHMENT_DIR, absolute
 */
export function createAttachmentStore(root) {
  const recordDir = (organizationId, recordId) => {
    assertId(organizationId);
    assertId(recordId);
    return path.join(root, organizationId.toLowerCase(), recordId);
  };
  const attachmentDir = ({ organizationId, recordId, id }) => {
    assertId(id);
    return path.join(recordDir(organizationId, recordId), id);
  };
  const tempName = (dir, label) => path.join(dir, `.${label}.${crypto.randomUUID()}.tmp`);

  return {
    root,

    /** Stores one chunk. Writing the same chunk again replaces it whole. */
    async writeChunk(where, variant, n, bytes) {
      assertVariant(variant);
      if (!Number.isInteger(n) || n < 0) throw new Error("attachment store: not a chunk number");
      const dir = attachmentDir(where);
      await fsp.mkdir(dir, { recursive: true });
      const temp = tempName(dir, `${variant}.${n}`);
      await fsp.writeFile(temp, bytes);
      await fsp.rename(temp, path.join(dir, `${variant}.${n}.part`));
    },

    /** { full: [n...], thumb: [n...] }: the chunks on disk. */
    async receivedChunks(where) {
      const received = { full: [], thumb: [] };
      let names = [];
      try {
        names = await fsp.readdir(attachmentDir(where));
      } catch (error) {
        if (error.code === "ENOENT") return received;
        throw error;
      }
      for (const name of names) {
        const match = PART_RE.exec(name);
        if (match) received[match[1]].push(Number(match[2]));
      }
      for (const variant of VARIANTS) received[variant].sort((a, b) => a - b);
      return received;
    },

    /** Whether a variant has been assembled. */
    async hasFile(where, variant) {
      assertVariant(variant);
      try {
        return (await fsp.stat(path.join(attachmentDir(where), variant))).isFile();
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    },

    /**
     * Joins chunks 0..count-1 into one temporary file, hashing as it goes.
     * Returns { size, sha256, head, commit(), discard() }: the caller checks
     * the result (checkAssembled), then commits it into place (removing the
     * chunks) or discards it. Streamed, so a file is never held in memory.
     */
    async assemble(where, variant, count) {
      assertVariant(variant);
      const dir = attachmentDir(where);
      const temp = tempName(dir, variant);
      const hash = crypto.createHash("sha256");
      let size = 0;
      let head = Buffer.alloc(0);
      const out = fs.createWriteStream(temp);
      try {
        for (let n = 0; n < count; n += 1) {
          const meter = new Transform({
            transform(chunk, _encoding, done) {
              hash.update(chunk);
              size += chunk.length;
              if (head.length < MAGIC_BYTES) head = Buffer.concat([head, chunk.subarray(0, MAGIC_BYTES - head.length)]);
              done(null, chunk);
            },
          });
          await pipeline(fs.createReadStream(path.join(dir, `${variant}.${n}.part`)), meter, out, { end: false });
        }
      } catch (error) {
        out.destroy();
        await fsp.rm(temp, { force: true });
        throw error;
      }
      await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));

      const removeParts = async () => {
        for (let n = 0; n < count; n += 1) {
          await fsp.rm(path.join(dir, `${variant}.${n}.part`), { force: true });
        }
      };
      return {
        size,
        sha256: hash.digest("hex"),
        head,
        async commit() {
          await fsp.rename(temp, path.join(dir, variant));
          await removeParts();
        },
        /** Drops the joined file; with restart, the chunks too. */
        async discard({ restart = false } = {}) {
          await fsp.rm(temp, { force: true });
          if (restart) await removeParts();
        },
      };
    },

    /** A read stream of an assembled variant. */
    openFile(where, variant) {
      assertVariant(variant);
      return fs.createReadStream(path.join(attachmentDir(where), variant));
    },

    /** Every file of one photo: chunks, assembled variants, temporaries. */
    async deleteAttachment(where) {
      await fsp.rm(attachmentDir(where), { recursive: true, force: true });
    },

    /** Every photo of one record, finished or not. */
    async deleteRecordFiles(organizationId, recordId) {
      await fsp.rm(recordDir(organizationId, recordId), { recursive: true, force: true });
    },

    /** Everything. demo:reset only. */
    async deleteEverything() {
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.mkdir(root, { recursive: true });
    },
  };
}
