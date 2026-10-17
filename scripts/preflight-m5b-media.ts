/** No app/cohort/network. Run serially after mobile's heavy window, with reviewed explicit tool paths. */
import assert from 'node:assert/strict';
import {readFileSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {LocalFfmpegInspector} from '../src/adapters/media/local-ffmpeg.ts';
import {processImage} from '../src/modules/files/image.ts';
import {AppError} from '../src/lib/errors.ts';
const [pngPath,videoPath,ffmpegPath,ffprobePath]=process.argv.slice(2);assert(pngPath&&videoPath&&ffmpegPath&&ffprobePath,'Supply reviewed PNG MP4 ffmpeg ffprobe paths');
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const png=readFileSync(resolve(pngPath)),video=readFileSync(resolve(videoPath));
assert.equal(sha(png),'d4477727b0d745528bda3a90bfe7c8aa83d4d02ea3a2d75f55fc0223afa8050f');
assert.equal(sha(video),'dfd84d0eb1a3d809ac5cfe5017c15134a14640c5aa42c9d0ee2a004f6a63bf2b');
const tool=(path:string)=>{const resolved=realpathSync(resolve(path));return {path:resolved,sha256:sha(readFileSync(resolved)),version:execFileSync(resolved,['-version'],{encoding:'utf8',timeout:15000,windowsHide:true,maxBuffer:1024*1024}).split(/\r?\n/)[0]};};
const ffmpeg=tool(ffmpegPath),ffprobe=tool(ffprobePath);
const image=await processImage(png,'image/png',true);assert.deepEqual(image.data,png);
const decoded=await new LocalFfmpegInspector(ffmpeg.path,ffprobe.path).inspectMp4(video);
// Decoder rejection source check only; native picker feasibility remains a separate mobile prerequisite.
const malformed=png.subarray(0,16);
await assert.rejects(processImage(malformed,'image/png',true),(e:unknown)=>e instanceof AppError&&e.statusCode===422&&e.code==='INVALID_IMAGE');
console.log(JSON.stringify({generated:true,cohort_started:false,ffmpeg,ffprobe,png:{sha256:sha(png),size:png.length,width:image.width,height:image.height,original_preserved:true},mp4:{sha256:sha(video),size:video.length,...decoded,full_decode:true},malformed_png:{sha256:sha(malformed),size:malformed.length,status:422,code:'INVALID_IMAGE',native_picker_verified:false}},null,2));
