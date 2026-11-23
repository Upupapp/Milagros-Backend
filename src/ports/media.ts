/** Local/provider video inspection boundary. A successful result requires full decoding, not magic bytes alone. */
export interface MediaInspector {
  inspectMp4(bytes: Buffer): Promise<{ width: number; height: number; duration_ms: number }>;
}
