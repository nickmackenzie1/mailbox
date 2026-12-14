import { createECDH, createPrivateKey, sign, randomBytes, hkdfSync, createCipheriv } from "node:crypto";
import { db } from "./db.js";
import { config } from "./config.js";

db.exec("CREATE TABLE IF NOT EXISTS push_keys (id INTEGER PRIMARY KEY CHECK(id=1), private_key TEXT NOT NULL); CREATE TABLE IF NOT EXISTS push_devices (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
const b64 = (b: Buffer) => b.toString("base64url");
const decode = (s: string) => Buffer.from(s,"base64url");
const ecdh = createECDH("prime256v1");
const stored = db.prepare("SELECT private_key FROM push_keys WHERE id=1").get() as {private_key:string}|undefined;
if (stored) ecdh.setPrivateKey(decode(stored.private_key));
else { ecdh.generateKeys(); db.prepare("INSERT INTO push_keys VALUES (1,?)").run(b64(ecdh.getPrivateKey())); }
const pub = ecdh.getPublicKey();
export const pushPublicKey = b64(pub);
const key = createPrivateKey({format:"jwk",key:{kty:"EC",crv:"P-256",x:b64(pub.subarray(1,33)),y:b64(pub.subarray(33)),d:b64(ecdh.getPrivateKey())}});
type Device = {endpoint:string,p256dh:string,auth:string};
function endpoint(value: string) {
  const u = new URL(value);
  const host = u.hostname;
  if (u.protocol !== "https:" || u.username || u.password || u.port || !(host === "fcm.googleapis.com" || host === "updates.push.services.mozilla.com" || host.endsWith(".push.apple.com") || host.endsWith(".notify.windows.com"))) throw new Error("Unsupported push service");
  return u;
}
export function subscribe(d: Device) {
  if (!config.uiPassword) throw new Error("Set UI_PASSWORD before enabling push");
  endpoint(d.endpoint);
  const p = decode(d.p256dh), a = decode(d.auth);
  if (p.length !== 65 || a.length !== 16 || p[0] !== 4) throw new Error("Invalid subscription keys");
  db.prepare("INSERT INTO push_devices(endpoint,p256dh,auth) VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,auth=excluded.auth").run(d.endpoint,d.p256dh,d.auth);
}
export function unsubscribe(url:string) { db.prepare("DELETE FROM push_devices WHERE endpoint=?").run(url); }
export function pushCount() { return (db.prepare("SELECT count(*) n FROM push_devices").get() as {n:number}).n; }
const hk = (ikm:Buffer,salt:Buffer,info:Buffer,len:number) => Buffer.from(hkdfSync("sha256",ikm,salt,info,len));
async function deliver(d:Device, body:string) {
  const u=endpoint(d.endpoint), client=decode(d.p256dh), ephemeral=createECDH("prime256v1");
  const server=ephemeral.generateKeys(), salt=randomBytes(16);
  const ikm=hk(ephemeral.computeSecret(client),decode(d.auth),Buffer.concat([Buffer.from("WebPush: info\0"),client,server]),32);
  const cek=hk(ikm,salt,Buffer.from("Content-Encoding: aes128gcm\0"),16);
  const nonce=hk(ikm,salt,Buffer.from("Content-Encoding: nonce\0"),12);
  const payload=Buffer.from(JSON.stringify({title:"Mailbox",body:body.slice(0,600)}));
  const cipher=createCipheriv("aes-128-gcm",cek,nonce);
  const encrypted=Buffer.concat([cipher.update(Buffer.concat([payload,Buffer.from([2])])),cipher.final(),cipher.getAuthTag()]);
  const header=Buffer.alloc(5); header.writeUInt32BE(4096); header[4]=server.length;
  const jwt=b64(Buffer.from(JSON.stringify({typ:"JWT",alg:"ES256"})))+"."+b64(Buffer.from(JSON.stringify({aud:u.origin,exp:Math.floor(Date.now()/1000)+3600,sub:process.env.PUSH_CONTACT || "mailto:admin@example.com"})));
  const token=jwt+"."+b64(sign("sha256",Buffer.from(jwt),{key,dsaEncoding:"ieee-p1363"}));
  const res=await fetch(u,{method:"POST",redirect:"error",signal:AbortSignal.timeout(15000),headers:{Authorization:"vapid t="+token+", k="+pushPublicKey,"Content-Encoding":"aes128gcm","Content-Type":"application/octet-stream",TTL:"3600"},body:Buffer.concat([salt,header,server,encrypted])});
  if(res.status===404||res.status===410) unsubscribe(d.endpoint);
  if(!res.ok) throw new Error("Push service HTTP "+res.status);
}
export async function sendPush(body:string) {
  if(config.dryRun || !config.uiPassword) return {sent:0,failed:0};
  const devices=db.prepare("SELECT * FROM push_devices").all() as Device[];
  const results=await Promise.allSettled(devices.map(d=>deliver(d,body)));
  return {sent:results.filter(r=>r.status==="fulfilled").length,failed:results.filter(r=>r.status==="rejected").length};
}
