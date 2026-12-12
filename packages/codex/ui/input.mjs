import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute } from 'node:path';
import { hasVisibleText, ToolError } from '../leanlink/store.mjs';

const fail=message=>{ throw new ToolError('TEXT_INPUT',message+' 未调用模型。'); };
export const maxBytes=24000;
const tooLarge='题面超过 24,000 个 UTF-8 字节，请缩短或拆分材料。';

export function validateText(text) {
  if (!hasVisibleText(text)) fail('题面为空，请填写问题和材料。');
  if (!text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text))
    fail('请使用 UTF-8 纯文本，移除二进制数据和控制字符。');
  const bytes=Buffer.byteLength(text);
  if (bytes>maxBytes) fail(tooLarge);
  return bytes;
}

// Read a bounded snapshot once. Neither the path nor the contents are commands.
export function readTaskFile(raw) {
  const name=raw.trim().replace(/^(["'])(.+)\1$/u,'$2');
  if (!isAbsolute(name) || /^[\\/]{2}/u.test(name) || !/\.(?:txt|md|csv|log|json)$/iu.test(extname(name)) ||
      (process.platform==='win32' && (!/^[A-Za-z]:[\\/]/u.test(name) || name.slice(2).includes(':'))))
    fail('请粘贴本机 .txt、.md、.csv、.log 或 .json 文件的绝对路径，可带引号。');
  let fd;
  try {
    if (!statSync(name).isFile()) fail('请选择普通文件。');
    fd=openSync(name,'r');
    const stat=fstatSync(fd);
    if (!stat.isFile()) fail('请选择普通文件。');
    if (stat.size>maxBytes+3) fail(tooLarge);
    const buf=Buffer.alloc(maxBytes+4);
    let n=0;
    while(n<buf.length) {
      const count=readSync(fd,buf,n,buf.length-n,null);
      if(!count) break;
      n+=count;
    }
    if(n!==stat.size) fail('文件读取时有变化，请重试。');
    let text;
    try {text=new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n));}
    catch {fail('文件编码有误，请另存为 UTF-8 纯文本。');}
    return {name:basename(name),text,bytes:validateText(text)};
  } catch(error) {
    if(error instanceof ToolError)throw error;
    fail('无法读取文件，请核对路径和访问权限。');
  } finally {
    if(fd!==undefined) closeSync(fd);
  }
}
