/** Local/provider video inspection boundary. A successful result requires full decoding, not magic bytes alone. */
export interface MediaInspector {
  inspectMp4(bytes: Buffer): Promise<{ width: number; height: number; duration_ms: number }>;
  /** A JPEG of a moment near the start, at most 960 px wide; null when the video cannot be read. 503 when the tool is missing or busy. */
  posterOfMp4(bytes: Buffer): Promise<Buffer | null>;
}
