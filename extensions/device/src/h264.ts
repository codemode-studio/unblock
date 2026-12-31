const START = Buffer.from([0, 0, 0, 1]);

/** The H.264 units of `data`, which has each one's length before it, as a stream has them. */
export const units = (data: Buffer) => {
  const parts: Array<Buffer> = [];
  for (let at = 0; at + 4 <= data.length;) {
    const length = data.readUInt32BE(at);
    parts.push(START, data.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return Buffer.concat(parts);
};

/** The two parameter sets of an `avcC` record, as a stream has them. */
export const parameters = (record: Buffer) => {
  const first = 8 + record.readUInt16BE(6);
  const second = first + 3 + record.readUInt16BE(first + 1);
  return Buffer.concat([
    START,
    record.subarray(8, first),
    START,
    record.subarray(first + 3, second),
  ]);
};
