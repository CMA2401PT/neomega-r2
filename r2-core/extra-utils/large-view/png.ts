// PNG 的每个 IDAT 共用一条 zlib 流；仅保留已压缩的数据和正在拼接的图片带。
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function chunk(name: string, data: Uint8Array<ArrayBuffer>): Blob {
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(0, data.length);
  header.set(new TextEncoder().encode(name), 4);
  let crc = 0xffffffff;
  for (const bytes of [header.subarray(4), data])
    for (const b of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 255];
  const checksum = new DataView(new ArrayBuffer(4));
  checksum.setUint32(0, ~crc);
  return new Blob([header, data, checksum]);
}

export async function encodePNG(width: number, height: number, bands: AsyncGenerator<Uint8Array<ArrayBuffer>>) {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 8);
  header.setUint8(9, 6); // RGBA
  const parts = [new Blob([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)]), chunk("IHDR", new Uint8Array(header.buffer))];
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const next = await bands.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() { await bands.return(undefined); },
  }).pipeThrough(new CompressionStream("deflate"));
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(chunk("IDAT", next.value));
    }
  } finally {
    reader.releaseLock();
  }
  parts.push(chunk("IEND", new Uint8Array()));
  return new Blob(parts, { type: "image/png" });
}
