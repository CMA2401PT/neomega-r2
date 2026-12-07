const DEFLATE_METHOD = 8;

export function canGzipAsset(entry) {
  return entry.header.method === DEFLATE_METHOD;
}

/**
 * [Contract] 1) 仅包装 ZIP DEFLATE(method=8) 条目，与 Go r2assets.OpenGzip 保持严格一致;
 * 2) 非 DEFLATE 条目立即抛错，防止输出损坏的 gzip 流。
 */
export function gzipAsset(entry) {
  if (!canGzipAsset(entry)) {
    throw Error(`ZIP 条目 ${entry.entryName} 压缩方式为 ${entry.header.method}，无法直接封装 gzip`);
  }
  const header = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(entry.header.crc, 0);
  trailer.writeUInt32LE(entry.header.size, 4);
  return Buffer.concat([header, entry.getCompressedData(), trailer]);
}
