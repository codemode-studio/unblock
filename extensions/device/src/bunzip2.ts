/** Unpacks bzip2, which Cisco packs its library with and Node can't read. Checks nothing itself. */
export const bunzip2 = (packed: Uint8Array): Buffer => {
  let at = 4 * 8;
  const bits = (count: number) => {
    let value = 0;
    for (let index = 0; index < count; index++, at++) {
      value = value * 2 + ((packed[at >> 3]! >> (7 - (at & 7))) & 1);
    }
    return value;
  };
  const BLOCK = 0x314159265359;
  const blockSize = (packed[3]! - 0x30) * 100_000;
  const out: Array<Buffer> = [];

  while (bits(48) === BLOCK) {
    at += 33;
    const origin = bits(24);
    const groups = bits(16);
    const symbols: Array<number> = [];
    for (let group = 0; group < 16; group++) {
      if (((groups >> (15 - group)) & 1) === 0) continue;
      const used = bits(16);
      for (let index = 0; index < 16; index++) {
        if ((used >> (15 - index)) & 1) symbols.push(group * 16 + index);
      }
    }

    const tableCount = bits(3);
    const order = Array.from({ length: tableCount }, (_, index) => index);
    const selectors = Array.from({ length: bits(15) }, () => {
      let place = 0;
      while (bits(1) === 1) place++;
      const [table] = order.splice(place, 1);
      order.unshift(table!);
      return table!;
    });
    const tables = Array.from({ length: tableCount }, () => {
      let length = bits(5);
      const lengths = Array.from({ length: symbols.length + 2 }, () => {
        while (bits(1) === 1) length += bits(1) === 0 ? 1 : -1;
        return length;
      });
      const codes = new Map<number, number>();
      let code = 0;
      for (let size = 1; size <= 20; size++) {
        for (const [symbol, each] of lengths.entries()) {
          if (each === size) codes.set((1 << size) | code++, symbol);
        }
        code <<= 1;
      }
      return codes;
    });

    const end = symbols.length + 1;
    const block = new Uint32Array(blockSize);
    const counts = new Uint32Array(256);
    let length = 0;
    const put = (byte: number, times: number) => {
      block.fill(byte, length, length + times);
      counts[byte]! += times;
      length += times;
    };
    let run = 0;
    let weight = 1;
    for (let index = 0; ; index++) {
      const table = tables[selectors[Math.floor(index / 50)]!]!;
      let code = 1;
      let symbol: number | undefined;
      while ((symbol = table.get(code)) === undefined) code = code * 2 + bits(1);
      if (symbol < 2) {
        run += weight << symbol;
        weight <<= 1;
        continue;
      }
      if (run > 0) put(symbols[0]!, run);
      run = 0;
      weight = 1;
      if (symbol === end) break;
      const [byte] = symbols.splice(symbol - 1, 1);
      symbols.unshift(byte!);
      put(byte!, 1);
    }

    const starts = new Uint32Array(256);
    for (let byte = 1; byte < 256; byte++) starts[byte] = starts[byte - 1]! + counts[byte - 1]!;
    for (let index = 0; index < length; index++) {
      const place = starts[block[index]! & 0xff]!++;
      block[place]! |= index << 8;
    }

    const bytes: Array<number> = [];
    let next = block[origin]! >>> 8;
    let same = 0;
    let last = -1;
    for (let index = 0; index < length; index++) {
      const entry = block[next]!;
      const byte = entry & 0xff;
      next = entry >>> 8;
      if (same === 4) {
        for (let times = 0; times < byte; times++) bytes.push(last);
        same = 0;
        last = -1;
        continue;
      }
      same = byte === last ? same + 1 : 1;
      last = byte;
      bytes.push(byte);
    }
    out.push(Buffer.from(bytes));
  }
  return Buffer.concat(out);
};
