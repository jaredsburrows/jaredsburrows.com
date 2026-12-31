// Shared by build-blog.mts, which writes width and height on each image in a
// post, and validate-site.ts, which measures the link-preview image.

import fs from 'node:fs';

/** Pixel size of a PNG or JPEG from its header, or undefined for anything else. */
export const imageSize = (file: string): { width: number, height: number } | undefined => {
  const data = fs.readFileSync(file);
  // PNG: an 8-byte signature, then IHDR, whose first two fields are the size.
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  // JPEG: a run of length-prefixed segments. The frame header (SOF0-SOF15,
  // less the three codes in that range that are not frames) carries the size.
  if (data.length >= 4 && data.readUInt16BE(0) === 0xffd8) {
    let offset = 2;
    while (offset + 9 <= data.length && data[offset] === 0xff) {
      const marker = data[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
      }
      offset += 2 + data.readUInt16BE(offset + 2);
    }
  }
  return undefined;
};
