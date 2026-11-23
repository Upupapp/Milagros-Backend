import { Worker } from 'node:worker_threads';
import { AppError } from '../../lib/errors.ts';
import { MIME, sniffMime } from '../files/purposes.ts';
import { MAX_BYTES } from './schemas.ts';
// Isolated JS heap, wall-clock timeout, and decoded-image/frame/page bounds. Not an OS RSS sandbox or malware scan.
export async function inspectOriginal(input: Buffer): Promise<{ mime: string; width: number | null; height: number | null }> {
  if (!input.length) throw new AppError(400, 'FILE_MISSING', 'Empty original');
  if (input.length > MAX_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Original exceeds 10 MiB', { max_bytes: MAX_BYTES });
  const mime = sniffMime(input);
  if (!mime || ![MIME.jpeg, MIME.png, MIME.webp, MIME.pdf].includes(mime as typeof MIME.jpeg))
    throw new AppError(422, 'FILE_TYPE_NOT_ALLOWED', 'Use JPEG, PNG, WebP or PDF');
  const script = `const {parentPort,workerData}=require('node:worker_threads');(async()=>{const b=Buffer.from(workerData.bytes);let width=null,height=null;if(workerData.mime==='application/pdf'){const {PDFDocument}=await import(workerData.pdf);const d=await PDFDocument.load(b,{updateMetadata:false});if(d.getPageCount()<1||d.getPageCount()>100)throw Error('PDF page limit');}else{const {default:sharp}=await import(workerData.sharp);const img=sharp(b,{limitInputPixels:16000000,failOn:'error',animated:true});const m=await img.metadata();if(!m.width||!m.height||m.width>8192||m.height>8192||(m.pages??1)!==1||m.width*m.height>16000000)throw Error('Image resource limit');await img.raw().toBuffer();width=m.width;height=m.height;}parentPort.postMessage({mime:workerData.mime,width,height});})().catch(()=>{parentPort.postMessage({invalid:true});});`;
  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(script, {
      eval: true,
      workerData: { bytes: input, mime, pdf: import.meta.resolve('pdf-lib'), sharp: import.meta.resolve('sharp') },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    const timer = setTimeout(() => finish(new AppError(422, 'ORIGINAL_RESOURCE_LIMIT', 'Original validation exceeded 5 seconds')), 5000);
    function finish(error?: Error, result?: { mime: string; width: number | null; height: number | null }) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result!);
    }
    worker.once('message', (v) =>
      v.invalid ? finish(new AppError(422, 'INVALID_ORIGINAL', 'Unreadable, encrypted or over-limit original')) : finish(undefined, v),
    );
    worker.once('error', () => finish(new AppError(422, 'ORIGINAL_RESOURCE_LIMIT', 'Original parser failed or exhausted its worker heap')));
    worker.once('exit', () => {
      if (!done) finish(new AppError(422, 'INVALID_ORIGINAL', 'Original parser exited'));
    });
  });
}
