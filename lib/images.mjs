import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { BridgeError } from "./wire.mjs";
import { within } from "./workspaces.mjs";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function mimeType(data) {
  if (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (data.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(data.toString("latin1", 0, 6))) return "image/gif";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  throw new BridgeError("INVALID_IMAGE", "Use PNG, JPEG, GIF or WebP images.");
}

export function imageBlocks(files = [], directories) {
  let remaining = MAX_IMAGE_BYTES;
  return files.map((file) => {
    let fd;
    try {
      if (!path.isAbsolute(file)) throw new BridgeError("INVALID_IMAGE", "Use an absolute image path.");
      const resolved = realpathSync(file);
      if (!directories.some((dir) => within(dir, resolved))) {
        throw new BridgeError("IMAGE_OUTSIDE_WORKSPACE", "Images must be inside this turn's workspace.");
      }
      fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size) throw new BridgeError("INVALID_IMAGE", "Expected a non-empty image file.");
      if (stat.size > remaining) throw new BridgeError("IMAGE_TOO_LARGE", "Images must total at most 4 MiB.");
      remaining -= stat.size;
      const data = Buffer.alloc(stat.size);
      if (readSync(fd, data) !== data.length) throw new BridgeError("INVALID_IMAGE", "Could not read the complete image.");
      return { type: "image", mimeType: mimeType(data), data: data.toString("base64") };
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError("INVALID_IMAGE", "Could not open the supplied image file.");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}
