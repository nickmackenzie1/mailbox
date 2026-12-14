import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { db } from "./db.js";
const run = promisify(execFile);
db.exec("CREATE TABLE IF NOT EXISTS ocr_cache (hash TEXT PRIMARY KEY, text TEXT NOT NULL)");
let tail: Promise<unknown> = Promise.resolve();
export function documentText(data:Buffer,pdf:boolean):Promise<string> {
  const task=tail.then(()=>read(data,pdf)); tail=task.catch(()=>{}); return task;
}
async function read(data:Buffer,pdf:boolean):Promise<string> {
  if (!data.length || data.length>20*1024*1024) throw new Error("Document exceeds OCR size limit");
  const hash=createHash("sha256").update(pdf?"pdf-v1":"image-v1").update(data).digest("hex");
  const cached=db.prepare("SELECT text FROM ocr_cache WHERE hash=?").get(hash) as {text:string}|undefined;
  if(cached) return cached.text;
  const dir=await mkdtemp(path.join(tmpdir(),"mailbox-ocr-"));
  const opts={timeout:60000,maxBuffer:8*1024*1024,env:{...process.env,OMP_THREAD_LIMIT:"2"}};
  try {
    const input=path.join(dir,pdf?"input.pdf":"input.img");
    await writeFile(input,data);
    const pages:string[]=[];
    if(pdf){
      const info=await run("pdfinfo",[input],opts);
      const count=Number(info.stdout.match(/^Pages:\s+(\d+)/m)?.[1]);
      if(!count || count>30) throw new Error("PDF page limit exceeded or invalid PDF");
      for(let i=1;i<=count;i++){
        const native=await run("pdftotext",["-f",String(i),"-l",String(i),"-layout",input,"-"],opts);
        if(native.stdout.replace(/\s/g,"").length>=100){pages.push(native.stdout);continue;}
        const prefix=path.join(dir,"page");
        await run("pdftoppm",["-f",String(i),"-l",String(i),"-r","220","-png","-singlefile",input,prefix],opts);
        pages.push(await imageText(prefix+".png",opts));
      }
    }else pages.push(await imageText(input,opts));
    if(pages.some(p=>!p.trim())) throw new Error("One or more document pages could not be read locally");
    const text=pages.map((p,i)=>"Page "+(i+1)+":\n"+p).join("\n\n");
    db.prepare("INSERT OR REPLACE INTO ocr_cache VALUES (?,?)").run(hash,text);
    return text;
  }finally{await rm(dir,{recursive:true,force:true});}
}
async function imageText(file:string,opts:{timeout:number;maxBuffer:number;env:NodeJS.ProcessEnv}){
  const {stdout}=await run("tesseract",[file,"stdout","-l","eng","--psm","11","tsv"],opts);
  const words=stdout.split("\n").slice(1).map(l=>l.split("\t")).filter(c=>c.length>=12 && c[0]==="5" && Number(c[10])>=35 && c[11].trim()).map(c=>({x:Number(c[6]),y:Number(c[7]),h:Number(c[9]),t:c.slice(11).join("\t")}));
  if(!words.length) throw new Error("No readable OCR text");
  const width=Math.max(...words.map(w=>w.x),1);
  return words.sort((a,b)=>a.y-b.y||a.x-b.x).map(w=>"[x="+Math.round(w.x/width*100)+"%, y="+w.y+"] "+w.t).join("\n");
}
