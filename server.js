import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const DATA = path.join(ROOT, 'data', 'bookings.json');
const CONFIG = path.join(ROOT, 'config', 'site.json');
const sessions = new Map();
const mime = {'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml'};
let writeQueue = Promise.resolve();
let bookingQueue = Promise.resolve();
async function serializeBooking(task){const run=bookingQueue.then(task,task);bookingQueue=run.then(()=>undefined,()=>undefined);return run;}
const hash = value => createHash('sha256').update(String(value)).digest('hex');
const safeEqual = (a,b) => { const x=Buffer.from(hash(a)); const y=Buffer.from(hash(b)); return timingSafeEqual(x,y); };
async function config(){ return JSON.parse(await readFile(CONFIG,'utf8')); }
async function bookings(){ try{return JSON.parse(await readFile(DATA,'utf8'));}catch{return [];} }
async function saveBookings(rows){ writeQueue = writeQueue.then(()=>writeFile(DATA, JSON.stringify(rows,null,2))); return writeQueue; }
function send(res,status,data,headers={}){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(JSON.stringify(data));}
async function body(req){let s='';for await(const c of req)s+=c;if(s.length>20000)throw new Error('Слишком большой запрос');return s?JSON.parse(s):{};}
function cookie(req){return (req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('lf_session='))?.split('=')[1];}
function owner(req){const token=cookie(req);const item=sessions.get(token);return !!item&&item.exp>Date.now();}
function localDate(d){return new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}
function parseTime(s){const [h,m]=s.split(':').map(Number);return h*60+m;}
function overlap(a,b,c,d){return a<d&&c<b;}
function getSlots(day, service, cfg, rows){
  const date=new Date(`${day}T12:00:00Z`); if(Number.isNaN(date.getTime()))return [];
  const weekday=date.getUTCDay(); if(!cfg.schedule.days.includes(weekday))return [];
  const start=parseTime(cfg.schedule.start), end=parseTime(cfg.schedule.end), step=cfg.schedule.slotStep||30, duration=service.duration;
  const active=rows.filter(x=>x.date===day&&!['cancelled','rejected'].includes(x.status)); const out=[];
  for(let t=start;t+duration<=end;t+=step){const finish=t+duration;const busy=active.some(x=>overlap(t,finish,parseTime(x.time),parseTime(x.time)+x.duration));if(!busy)out.push(`${String(Math.floor(t/60)).padStart(2,'0')}:${String(t%60).padStart(2,'0')}`);}
  return out;
}
async function api(req,res,url){
 const cfg=await config();
 if(req.method==='GET'&&url.pathname==='/api/config')return send(res,200,{...cfg,admin:undefined});
 if(req.method==='GET'&&url.pathname==='/api/slots'){const service=cfg.services.find(x=>x.id===url.searchParams.get('service'));const day=url.searchParams.get('date');if(!service||!/^\d{4}-\d{2}-\d{2}$/.test(day||''))return send(res,400,{error:'Выберите услугу и дату'});return send(res,200,{slots:getSlots(day,service,cfg,await bookings())});}
 if(req.method==='POST'&&url.pathname==='/api/bookings'){let b;try{b=await body(req)}catch{return send(res,400,{error:'Некорректные данные'});}const service=cfg.services.find(x=>x.id===b.serviceId);if(!service)return send(res,400,{error:'Услуга не найдена'});if(!b.name?.trim()||!/^\+?[0-9 ()-]{8,20}$/.test(b.phone||''))return send(res,400,{error:'Укажите имя и корректный телефон'});if(!/^\d{4}-\d{2}-\d{2}$/.test(b.date||'')||!/^\d{2}:\d{2}$/.test(b.time||''))return send(res,400,{error:'Выберите дату и время'});return await serializeBooking(async()=>{const rows=await bookings();const slots=getSlots(b.date,service,cfg,rows);if(!slots.includes(b.time))return send(res,409,{error:'Это время уже занято. Обновите список свободного времени.',slots});const item={id:randomBytes(8).toString('hex'),name:b.name.trim().slice(0,100),phone:b.phone.trim(),comment:String(b.comment||'').slice(0,1000),serviceId:service.id,serviceName:service.name,duration:service.duration,price:service.price,date:b.date,time:b.time,status:'new',createdAt:new Date().toISOString()};rows.push(item);await saveBookings(rows);return send(res,201,{booking:{id:item.id,service:item.serviceName,date:item.date,time:item.time,status:'new'}});});}
 if(req.method==='POST'&&url.pathname==='/api/admin/login'){let b;try{b=await body(req)}catch{return send(res,400,{error:'Некорректный запрос'});}const password=process.env.ADMIN_PASSWORD;if(!password)return send(res,503,{error:'Владелец ещё не задал ADMIN_PASSWORD. Настройте переменную окружения и перезапустите сервер.'});if(b.username!==cfg.admin.username||!safeEqual(b.password||'',password))return send(res,401,{error:'Неверный логин или пароль'});const token=randomBytes(32).toString('hex');sessions.set(token,{exp:Date.now()+8*60*60*1000});return send(res,200,{ok:true},{'Set-Cookie':`lf_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`});}
 if(url.pathname.startsWith('/api/admin/')){if(!owner(req))return send(res,401,{error:'Требуется вход владельца'});
  if(req.method==='POST'&&url.pathname==='/api/admin/logout'){sessions.delete(cookie(req));return send(res,200,{ok:true},{'Set-Cookie':'lf_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'});}
  if(req.method==='GET'&&url.pathname==='/api/admin/bookings')return send(res,200,{bookings:await bookings()});
  if(req.method==='GET'&&url.pathname==='/api/admin/config')return send(res,200,{config:await config()});
  if(req.method==='PUT'&&url.pathname==='/api/admin/config'){let next;try{next=await body(req)}catch{return send(res,400,{error:'Некорректный JSON'});}if(!next.brand||!Array.isArray(next.services)||!Array.isArray(next.gallery)||!next.schedule)return send(res,400,{error:'Проверьте обязательные поля: brand, services, gallery, schedule'});await writeFile(CONFIG,JSON.stringify({...next,admin:cfg.admin},null,2));return send(res,200,{ok:true});}
  const match=url.pathname.match(/^\/api\/admin\/bookings\/([a-f0-9]+)$/);if(match&&req.method==='PATCH'){let b;try{b=await body(req)}catch{return send(res,400,{error:'Некорректный запрос'});}const rows=await bookings(),i=rows.findIndex(x=>x.id===match[1]);if(i<0)return send(res,404,{error:'Запись не найдена'});if(!['new','confirmed','completed','cancelled','rejected'].includes(b.status))return send(res,400,{error:'Недопустимый статус'});rows[i].status=b.status;await saveBookings(rows);return send(res,200,{booking:rows[i]});}
 }
 return send(res,404,{error:'Не найдено'});
}
const server=http.createServer(async(req,res)=>{const url=new URL(req.url,'http://localhost');try{if(url.pathname.startsWith('/api/'))return await api(req,res,url);let p=decodeURIComponent(url.pathname);if(p==='/')p='/index.html';if(p==='/admin')p='/admin.html';const file=path.resolve(ROOT,'public',`.${p}`);if(!file.startsWith(path.resolve(ROOT,'public')+path.sep))return send(res,403,{error:'Forbidden'});try{const data=await readFile(file);res.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream'});res.end(data);}catch{res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});res.end('Not found');}}catch(e){console.error(e);send(res,500,{error:'Внутренняя ошибка сервера'});}});
await mkdir(path.dirname(DATA),{recursive:true});
server.listen(PORT,()=>console.log(`АВТОСЕРВИС demo: http://localhost:${PORT}\nOwner login: owner; set ADMIN_PASSWORD before using admin.`));
