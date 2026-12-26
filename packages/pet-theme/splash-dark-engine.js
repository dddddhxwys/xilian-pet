/**
 * 昔涟 DSH 伴生主题 · 暗色「δ-me13 终端→如我所书」开屏渲染引擎（纯零 DOM，支持 Web Worker OffscreenCanvas 与主线程）
 *
 * 暗色渲染段与独立预览共用源文件，由 node startup-animation/build.mjs 同步。
 */
import { computeStageTransform, mapTargetToStage, sampleSvgPath } from './splash-engine.js'

export const SPLASH_DARK_DURATION_SEC = 4.1

export function runDarkSplashEngine(opts = {}) {
  const canvas = opts.canvas
  const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
  if (!ctx) {
    if (typeof opts.onError === 'function') opts.onError('no-2d-context', { status: 'done', error: 'no-2d-context' })
    return { stop() {}, setTarget() {}, resize() {} }
  }
  const images = Array.isArray(opts.images) ? opts.images : []
  const Path2DCtor = opts.Path2DCtor || (typeof Path2D === 'function' ? Path2D : null)
  if (!Path2DCtor) {
    if (typeof opts.onError === 'function') opts.onError('no-path2d', { status: 'done', error: 'no-path2d' })
    return { stop() {}, setTarget() {}, resize() {} }
  }
  let dpr = Math.min(1.25, Math.max(1, Number(opts.renderScale) || 1))
  let stage = computeStageTransform(opts.vpW || 1200, opts.vpH || 640, 1200, 640)
  let landingTarget = opts.target || null
  const nowMs = typeof opts.nowMs === 'function'
    ? opts.nowMs
    : () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
  const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : nowMs()
  const requestFrame = typeof opts.requestFrame === 'function' ? opts.requestFrame : null
  const cancelFrame = typeof opts.cancelFrame === 'function' ? opts.cancelFrame : null
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : (fn, ms) => setTimeout(fn, ms)
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : (id) => clearTimeout(id)
  const offscreenCanvases = []
  const timers = new Set()
  let stopped = false
  let rafId = 0
  const diag = {
    status: 'playing',
    theme: 'dark',
    reason: '',
    error: '',
    loadMs: 0,
    settleMs: 0,
    frames: 0,
    avgFrameMs: 0,
    maxFrameMs: 0,
    maxRafGapMs: 0,
    jankFrames: 0,
  }
  const later = (fn, delay) => {
    const id = setTimer(() => { timers.delete(id); if (!stopped) fn() }, Math.max(0, delay))
    timers.add(id)
    return id
  }
  const design = (w, h) => {
    const a = opts.createCanvas(w, h)
    offscreenCanvases.push(a)
    return a
  }

  const W=1200,H=640,D=SPLASH_DARK_DURATION_SEC
  const files=images.slice(0,5)
// BEGIN SHARED RENDERER
// Keep the original pen physics on its own clock. Only playback is retimed.
const motionSpan=4.8,playTime=t=>t*motionSpan/D
const {sin,cos,PI,min,max,sqrt,exp,abs,pow,floor,hypot}=Math,TAU=2*PI
let seed=17,q=0,c
const r=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)
const clamp=t=>min(1,max(0,t)),s=t=>clamp(t)**2*(3-2*clamp(t)),S=(a,b,x)=>s((x-a)/(b-a)),E=(a,b)=>S(a,b,q),mix=(a,b,u)=>a+(b-a)*u
const opt=[{sway:1,light:1}]
const cache=new Map(),path=d=>{if(typeof d!=='string')return d;if(!cache.has(d))cache.set(d,new Path2DCtor(d));return cache.get(d)}
function shape(d,f,l,w=1){const p=path(d);if(f){c.fillStyle=f;c.fill(p)}if(l){c.strokeStyle=l;c.lineWidth=w;c.stroke(p)}}
function group(a,fn){if(a<=.001)return;c.save();c.globalAlpha*=clamp(a);fn();c.restore()}
function move(x,y,k=1,rot=0){c.translate(x,y);c.rotate(rot);c.scale(k,k)}
function box(x,y,w,h,col){c.fillStyle=col;c.fillRect(x,y,w,h)}
function dot(x,y,k,col,ry=k,ang=0){c.beginPath();c.ellipse(x,y,k,ry,ang,0,TAU);c.fillStyle=col;c.fill()}
function line(x,y,u,v,col,w=1){c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.strokeStyle=col;c.lineWidth=w;c.stroke()}
function grad(x,y,u,v,...cols){const g=c.createLinearGradient(x,y,u,v);cols.forEach((col,i)=>g.addColorStop(i/(cols.length-1),col));return g}
function glow(x,y,w,h,col,a=1){group(a,()=>{move(x,y);c.scale(w,h);let g=c.createRadialGradient(0,0,0,0,0,1);g.addColorStop(0,col);g.addColorStop(.45,col+'5a');g.addColorStop(1,col+'00');box(-1,-1,2,2,g)})}

function star(x,y,k,col,rot=0){c.save();move(x,y,k,rot);shape('M0 -1.5Q.09 -.1 1 0Q.1 .07 0 1.5Q-.08 .09 -1 0Q-.07 -.09 0 -1.5',col);c.restore()}
const stars=Array.from({length:43},()=>[r()*W,r()*H,r(),r()*TAU,r()])

const paths=new Map()
function vaneTokens(d){
 if(!paths.has(d))paths.set(d,d.match(/[MLCQ]|-?[\d.]+/g))
 return paths.get(d)
}
function pen(bend,breath,flick,roll){
 const outline='#36283b',dark='#633b33',cream='#ffefca'
 const bronze=grad(388,166,411,140,'#6a3c30','#9d684d','#ffe6ac','#be9066','#70402f')
function deform(x,y){return vane(x,y,bend,breath,flick,roll)}

function flex(d){
 if(typeof d!=='string')return d
 const out=new Path2DCtor()
 let op='',args=[]
 for(let token of vaneTokens(d)){
  if('MLCQ'.includes(token)){op=token;continue}
  args.push(+token)
  if(args.length===(op==='C'?6:op==='Q'?4:2)){
   const pts=[]
   for(let i=0;i<args.length;i+=2)pts.push(...deform(args[i],args[i+1]))
   out[({M:'moveTo',L:'lineTo',C:'bezierCurveTo',Q:'quadraticCurveTo'})[op]](...pts)
   args=[]
  }
 }
 return out
}
const paint=shape
function drawVane(){
 const shape=(d,f,l,w)=>paint(flex(d),f,l,w)

 const feather='M18.7 89.1C42 59 93 39 141 33Q162 29 177 29C194 22 223 24 238 29L257 36Q276 43 288 45L327 60Q344 66 353 77L378 114L392 152Q355 146 334 133L303 115Q285 103 260 85Q236 76 203 69L217 65Q207 66 200 70Q176 66 157 70L167 61Q158 70 150 70Q141 71 133 73C87 65 62 67 18.7 89.1L18.7 89.1'
 shape(feather,grad(19,82,371,109,'#fbefd3','#ebd3b0','#b9a6cc','#cab6de','#ebc5d4','#f3dbe1','#fff5ef','#f6d0dc'),outline,2.8)
 c.save();c.clip(flex(feather))
 shape('M18 90C89 36 207 33 285 65Q326 81 364 121C321 81 203 45 159 64L63 81L18 90',grad(95,37,112,72,'#aa5db12b','#fff2d284','#fff6e4c2'))
 shape('M19 89Q61 54 105 54Q140 40 180 46Q126 49 105 60Q62 61 19 89',grad(34,73,158,44,'#fff8bd','#937bae','#aa8fb6'))
 shape('M60 70C110 53 171 38 213 50Q173 54 144 68L107 72L60 70',grad(66,55,171,65,'#fff3c1ab','#df9bed77','#eba4d2aa'))
 shape('M19 89Q83 31 175 32Q200 25 240 34Q206 21 168 29Q82 38 19 89','#fff7e182')
 shape('M192 22L209 73L343 130L361 74Q270 26 192 22',grad(228,24,211,71,'#ffebfc30','#ffecf480','#fff5f326'))
 shape('M178 32C227 22 320 67 355 109Q294 58 262 53Q216 33 178 32','#fffaf894')
 shape('M125 73C196 31 249 49 364 122Q256 75 221 68Q182 62 167 68L125 73',grad(241,52,239,78,'#fbfafa70','#ffe5f7cc','#fff5f54a'))
 shape('M172 33Q285 35 367 121Q262 49 172 33','#bb94b5a3')
 shape('M153 66C193 47 248 41 359 119C265 64 211 44 153 66','#fffeffbb')
 shape('M236 77L263 84L301 99L292 99Q308 103 351 127L369 145L333 136L236 77','#eba7b3ab')
 shape('M267 87L297 98L286 97Q325 121 347 132L362 140L333 132L267 87','#fff4f1')
 shape('M328 68Q361 100 360 118Q351 90 313 66','#da769e55')
 for(let i=0;i<28;i++){
  const f=i/27,ax=27+312*f,ay=85-146*f+163*f*f
  const d=new Path2DCtor();d.moveTo(...deform(ax,ay))
  d.quadraticCurveTo(...deform(ax+26,ay-12),...deform(ax+52,ay-6+f*20))
  shape(d,null,i%4?'#fff8e848':'#fdb6d571',.85)
 }
 shape('M44 72C151 16 273 39 357 116',null,'#fffef170',1.7)
 shape('M122 74Q157 58 174 53M198 72Q224 58 249 65M219 72Q252 70 284 83',null,'#fffcf6a3',1.4)
 for(const [x,y,k] of [[79,57,2.8],[169,43,5.4],[205,50,2.5]]){
  star(...deform(x,y),k+1.8,'#ffd2a9a3',.23)
  star(...deform(x,y),k,'#fff6da',.23)
 }
const glintFront=218+roll*150
 c.globalCompositeOperation='screen'
 box(0,-40,400,230,grad(glintFront-88,10,glintFront+88,87,'#ffefec00','#fffcda55','#fff9f300'))

 c.restore()
 }
 drawVane()
 shape('M262 85Q287 100 306 111L299 106Q317 119 339 128L346 138C339 135 315 123 302 115Q271 95 262 85L262 85',grad(289,100,298,116,'#f4d596','#845333','#c2976f'),dark,1.4)
 shape('M320 114Q347 135 377 143L389 158Q345 149 327 131L320 114',grad(356,128,350,149,'#ffe8b7','#d1a87e','#78503d'),dark,2)
 shape('M334 126Q366 146 381 146',null,cream,1.54)
 shape('M370 153L394 140L450 174L456 202L433 202Q416 194 399 181L370 153',bronze,outline,2.1)
 shape('M397 158Q400 183 430 197L436 171L397 158','#342337',dark,1.6)
 shape('M405 158L436 170L427 196Q411 187 405 158L405 158',grad(428,166,416,187,'#162344','#537bc9','#a8e6fa','#6a88d4','#ddacdf'),outline,1.7)
 shape('M408 164L426 174L424 189L420 175L408 164','#d4f5ff')
 shape('M425 173L433 171L427 192L425 173','#345aa5')
 shape('M413 179L421 182L427 194L413 179','#f6bae9')
 shape('M424 155Q445 161 451 189L437 179L434 170L424 155',grad(429,169,440,156,'#79513a','#f4d6a7','#b58965'),dark,1.7)
 shape('M380 159L409 178L394 152L380 143L380 159','#8c5b45',dark,1.7)
 shape('M350 87L371 101Q390 125 402 141L379 153Q357 131 350 87L350 87',grad(373,109,353,125,'#ffebbf','#d6b488','#9a7157'),dark,1.9)
 shape('M353 77Q383 94 390 121L386 139Q375 105 353 77L353 77',grad(363,110,385,90,'#8f5e45','#f4d99f','#b58059'),dark,2)
 shape('M353 77C353 99 370 117 386 123Q376 108 366 99L353 77',grad(365,84,354,107,'#fcdfac','#e6c396','#926448'),dark,1.8)
 shape('M349 93Q361 116 384 121L390 142Q365 120 349 93L349 93',grad(359,121,372,106,'#7e5341','#f0c999','#ffe4ae'),dark,1.75)
 shape('M353 114Q361 124 388 137L392 156Q367 154 353 114L353 114',grad(362,139,381,126,'#774938','#d7ad81','#fff0cb'),dark,2)
 shape('M384 103Q398 115 396 134L390 139L384 103',grad(388,116,398,112,'#d5a676','#ffdfb2','#83543e'),dark,1.5)
 shape('M389 115Q406 125 406 142L386 149Q394 134 389 115L389 115',grad(390,130,405,129,'#a97352','#eac392','#8c5d46'),dark,1.74)
 shape('M362 91Q371 105 377 108M358 108Q374 122 378 123M362 128L380 143M391 124L396 131',null,'#ffefc2b0',1.7)
 shape('M387 148Q392 128 416 143Q397 155 406 176L394 161L387 148',grad(393,139,409,157,'#804f38','#ffdfa5','#ba8e62','#8d5741','#ffe7bd'),dark,2)
 shape('M388 151Q397 135 415 143',null,'#f8deb8',2.2)
 shape('M375 154Q397 162 405 179L383 166L375 154',grad(391,160,386,170,'#ffe6b4','#c69a69','#8c593b'),dark,1.5)
 shape('M437 167Q445 169 454 189L435 207L426 196L437 167',grad(434,177,446,192,'#865742','#efc990','#b07d56','#ffe8ab'),dark,2)
 shape('M435 201Q432 192 439 179L445 187L455 181L469 197L450 217L435 211L435 201',bronze,dark,2)
 shape('M437 208Q444 183 459 187L466 196Q451 187 444 212L437 208',grad(441,191,451,207,'#8e5b42','#f3d4a4','#9d694e'),dark,1)
 shape('M446 197L454 189L456 197L450 202L446 197','#ffe4ae')
 c.save()
 move(456,205,1,.688)
 const metal=grad(0,-13,0,13,'#79513c','#e0ba8b','#faf0cc','#c69564','#77472e')
 const ivory=grad(0,-13,0,13,'#a78d86','#f9ecdd','#fff8f1','#c5b5ac')
 const graphite=grad(0,-13,0,13,'#181426','#45363d','#554445','#302637','#171524')
 shape('M-6 -10L7 -12Q30 -7 62 -11L100 -13L106 -10L113 -12L146 -6L155 -9L160 7L135 8L110 13L105 10L99 13L64 11Q30 8 7 13L-6 9L-6 -10',graphite,outline,1.9)
 shape('M-4 -11L7 -13Q12 -9 18 -10L8 -6L-1 -2L-8 4L-4 -11',metal,dark,1.16)
 shape('M12 -9Q27 -4 36 -8Q26 -9 12 -9M16 10Q29 7 37 10Q23 4 16 10','#efcd9b')
 shape('M26 -1Q46 -13 68 -11L100 -13L108 -10L114 -12Q129 -9 142 -9L139 10L111 13L105 10L99 13L72 10Q48 12 26 -1L26 -1',ivory,dark,1.1)
 shape('M7 0L15 -3L27 -2Q53 -17 97 -12L106 0L98 12Q54 16 27 2L15 4L7 0',metal,'#664936',1)
 shape('M28 0Q46 -14 70 -8L86 0Q59 15 28 0L28 0',graphite,outline,1.15)
 shape('M33 0L55 -5Q66 -6 82 0L62 0L33 0','#69565a')
 shape('M34 0L57 5L81 0L59 8L34 0','#201b2f')
 shape('M20 0L26 -4L32 0L26 4L20 0 M84 0L91 -5L99 0L91 5L84 0',graphite,'#fff1c8',.91)
 shape('M88 0L91 -3L95 0L91 2L88 0','#fff5ed')
 shape('M94 -11Q70 -11 60 -9Q75 -10 94 -7M89 10Q79 10 70 9L90 8','#fff5cf')
 shape('M100 -13L106 -10L113 -12L109 0L114 12L106 10L99 13L104 0L100 -13',metal,dark,1.14)
 shape('M112 -12Q126 -8 143 -8L138 9Q122 8 112 12Q116 4 112 -12',ivory,'#aa8361',.91)
 shape('M118 -6Q129 -2 138 -3L135 2L119 5L118 -6','#fffaf3')
 shape('M139 -7L147 -9L157 -6L159 5L145 7L137 5L132 0L139 -7',metal,dark,1.31)
 shape('M124 -5L135 -10Q149 -13 148 -5L143 0L151 6Q146 13 137 10L124 3L115 0L124 -5',metal,dark,1.13)
 shape('M118 0L127 -4L134 0L127 4L118 0','#b4865d',cream,.72)
 shape('M147 -5C147 -12 134 -11 134 -4C134 3 145 2 144 -4Q143 -9 139 -6Q137 -3 140 -3M147 7C144 12 135 9 135 6Q134 0 142 2Q146 5 141 6',null,'#825134',1.96)
 shape('M147 -6Q141 -13 135 -6M135 6Q135 2 140 1',null,'#ffe4b3',1.2)
 shape('M146 -6Q162 -5 181 -15Q207 -5 238 -2L238 2Q207 6 181 15Q160 6 146 7L146 -6',metal,dark,1.9)
 shape('M148 -3Q164 -2 183 -12L197 -6L181 -8Q163 1 148 -3','#ffe8ba')
 shape('M153 -3L163 -7Q192 -3 201 0Q191 8 163 6L153 3L153 -3','#654330')
 shape('M154 0L165 -5L190 0L165 5L154 0','#ffefc3')
 shape('M177 -12Q207 -3 207 0Q204 5 176 12M181 -10Q184 7 215 5',null,'#8a6044',.88)
 line(187,0,237,0,'#573129',1.4)
 dot(190,0,4.4,'#684331');dot(190,0,3.01,'#ffdc72');dot(191,-1,1.15,cream)
 shape('M229 0L237 -3L241 0L237 3L229 0','#ffe590','#a97942',.8)
 c.restore()
}






const first=.7,last=3.04,slash=String.fromCharCode(92)
const title="As I've Written",verb="Invoke-Item",prefix=verb+' ".'+slash
const command=prefix+title+'.pdf"',beginTitle=prefix.length,endTitle=beginTitle+title.length
const pitch=21,origin=225,baseline=361,unit=3,topY=300,cellHeight=86
const tint=i=>i<verb.length?'#b7e4fa':i>=beginTitle&&i<endTitle?'#fff5ef':'#9ab5ce'

const family='"Cascadia Mono","Cascadia Code",Consolas,"SFMono-Regular",Menlo,"DejaVu Sans Mono",monospace'
const sheet=design(command.length*pitch*unit,cellHeight*unit)
const gc=sheet.getContext('2d',{willReadFrequently:true})
gc.scale(unit,unit)
gc.font='54px '+family
const fontSize=54*pitch/gc.measureText('M').width
gc.font=fontSize+'px '+family
gc.textAlign='center'
function terminalText(ch,x,y,col){
 c.save();c.font=fontSize+'px '+family;c.textAlign='center';c.fillStyle=col;c.fillText(ch,x,y);c.restore()
}
const guides={
 o:['M12 1C5 1 1 6 1 15C1 25 5 30 12 30C19 30 23 25 23 15C23 6 19 1 12 1'],
 p:['M1 0V40','M1 7C9 -5 23 -3 23 13C23 30 9 33 1 26'],
 e:['M1 15H23C23 -5 1 -3 1 15C1 29 10 33 22 27'],
 n:['M1 1V30','M1 10C7 -2 23 -4 23 10V30'],
 '"':['M1 0V12','M14 0V12'],
 A:['M1 39L13 0L26 39','M5 26H22'],
 s:['M20 3C8 -2 1 2 1 8C1 15 21 13 21 22C21 29 12 32 1 28'],
 I:['M1 0H19','M10 0V39','M1 39H19'],
 "'":['M4 0L3 12'],
 v:['M1 0L12 30L24 0'],
 W:['M0 0L5 39L14 13L22 39L27 0'],
 r:['M1 0V30','M1 12Q8 -2 22 2'],
 i:['M2 12H13V41','M2 41H23','M13 0V1'],
 t:['M9 0V28Q9 39 23 36','M1 10H22']
}


Object.assign(guides,{
 '.':['M0 0V1'],
 d:['M22 0V41','M22 15C-7 -3 -6 56 22 35'],
 f:['M22 1Q9 -1 9 11V41','M1 12H22']
})
const vec=(a,b)=>[b[0]-a[0],b[1]-a[1]],norm=v=>hypot(...v),world=p=>p
const times=[],strokes=[],samples=[],liftIntervals=[],cells=[],accents=[]
let clock=first
function add(x,y,h,air,t){
 samples.push({x,y:y-h,w:air?0:4.45,air,h,t})
}
for(let i=0;i<command.length;i++){
 const letter=command[i]
 if(letter===' ')continue
 const left=i*pitch,offset=origin+left
 gc.fillStyle=tint(i)
 gc.fillText(letter,left+pitch*.5,baseline-topY)
 if(i<beginTitle)continue
 const pix=gc.getImageData(left*unit,0,pitch*unit,cellHeight*unit)
 const solid=[]
 let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity
 for(let j=3;j<pix.data.length;j+=4){
  if(!pix.data[j])continue
  const x=(j>>2)%pix.width,y=floor((j>>2)/pix.width)
  solid.push([x,y,j,pix.data[j]])
  x0=min(x,x0);x1=max(x,x1);y0=min(y,y0);y1=max(y,y1)
 }
 const lines=guides[letter].map(d=>sampleSvgPath(d,.5).points.map(p=>[p.x,p.y]))
 const pts=lines.flat(),xs=pts.map(a=>a[0]),ys=pts.map(a=>a[1]),xmin=min(...xs),xmax=max(...xs),ymin=min(...ys),ymax=max(...ys)
 const padX=min((x1-x0)/2,2.22*unit),padY=min((y1-y0)/2,2.12*unit)
 const stretch=(a,b,v,m,n,p)=>a===b?(m+n)*.5:mix(m+p,n-p,(v-a)/(b-a))
 const route=[]
 for(const [j,line] of lines.entries()){
  const track=line.map(([x,y])=>[stretch(xmin,xmax,x,x0,x1,padX),stretch(ymin,ymax,y,y0,y1,padY)])
  const [x,y]=track[0],ax=offset+x/unit,ay=topY+y/unit
  if(samples.length){
   const from=samples.at(-1),dx=ax-from.x,dy=ay-from.y
   const jump=command[i-1]===' '&&j===0
   const lift=jump?18:letter==='"'||letter==='i'&&j===2?13:6.5
   const dt=jump?.136:.029+norm([dx,dy])*.00117
   liftIntervals.push([clock,clock+dt])
   for(let k=1;k<=32;k++){
    const u=k/32,h=sin(PI*u)**1.7
    add(from.x+dx*s(u)+dy*h*.11,from.y+dy*s(u),h*lift,true,clock+dt*u)
   }
   clock+=dt
  }
  const stroke={letter,at:clock,from:[ax,ay],i,j}
  if(letter==='"'&&j===1||letter==="'"||letter==='i'&&j===2)accents.push(strokes.length)
  strokes.push(stroke)
  const dist=[0]
  for(let k=1;k<track.length;k++)dist.push(dist[k-1]+norm(vec(track[k-1],track[k]))/unit)
  const len=dist.at(-1),duration=.048+len*.00221
  for(const [k,[px,py]] of track.entries()){
   const f=dist[k]/max(.001,len),t=clock+duration*(f+.048*sin(TAU*f))
   add(offset+px/unit,topY+py/unit,0,false,t)
   route.push([px,py,t])
  }
  clock+=duration
  stroke.until=clock
 }
 // Each ink pixel belongs to the nearest point along a stroke of the rendered font.
 const reveal=solid.map(([x,y,j,a])=>{
  let best=Infinity,arrival=0
  for(const [px,py,t] of route){
   const d=(px-x)**2+(py-y)**2
   if(d<best){best=d;arrival=t}
  }
  return [j,a,arrival]
 })
 cells.push({i,letter,pix,reveal,at:route[0][2],end:clock,drawn:-1})
}
const rate=(last-first)/(clock-first),beat=t=>first+(t-first)*rate
for(let o of samples){o.t=beat(o.t);times.push(o.t)}
for(let o of liftIntervals){o[0]=beat(o[0]);o[1]=beat(o[1])}
function sample(t){
 let lo=0,hi=samples.length-1
 while(lo<hi){const m=(lo+hi+1)>>1;if(times[m]<=t)lo=m;else hi=m-1}
 const a=samples[lo],b=samples[min(samples.length-1,lo+1)],f=clamp((t-a.t)/max(.000001,b.t-a.t))
 return {x:mix(a.x,b.x,f),y:mix(a.y,b.y,f),h:mix(a.h,b.h,f),w:mix(a.w,b.w,f),i:lo,down:t>=first&&t<=last&&!b.air}
}
function letterRange(a,b,x,y,k=1){
 const w=(b-a)*pitch
 c.drawImage(sheet,a*pitch*unit,0,w*unit,sheet.height,x-w*k/2,y-(baseline-topY)*k,w*k,cellHeight*k)
}
function drawInk(t){
 const raw=first+(t-first)/rate
 for(const i of printed){
  const on=t>=arrivals[i]-1e-6
  if(visible[i]===on)continue
  visible[i]=on
  gc.clearRect(i*pitch,0,pitch,cellHeight)
  if(on){gc.fillStyle=tint(i);gc.fillText(command[i],(i+.5)*pitch,baseline-topY)}
 }
 for(const cell of cells){
  const stage=raw<cell.at?0:raw>=cell.end-.000001?2:1
  if(stage!==1&&stage===cell.drawn)continue
  const ox=cell.i*pitch*unit
  cell.drawn=stage
  if(!stage){gc.clearRect(ox/unit,0,pitch,cellHeight);continue}
  for(let [j,a,start] of cell.reveal)cell.pix.data[j]=stage===2||start<=raw?a:0
  gc.putImageData(cell.pix,ox,0)
 }
}

const TX=456+241*cos(.688),TY=205+241*sin(.688)
const cosB=cos(.688),sinB=sin(.688)
const L=(TX-18.7)*cosB+(TY-89.1)*sinB,V=(TX-18.7)*sinB-(TY-89.1)*cosB
const start=samples[0],finish=samples.at(-1),beats=strokes.map(o=>first+(o.at-first)*rate)

function spline(t,keys){
 let i=0
 while(i<keys.length-2&&keys[i+1][0]<t)i++
 const a=keys[max(0,i-1)],b=keys[i],d=keys[i+1],e=keys[min(i+2,keys.length-1)]
 const dt=d[0]-b[0],u=clamp((t-b[0])/dt)
 return b.slice(1).map((v,n)=>{
  const k=n+1,m0=(d[k]-a[k])/(d[0]-a[0]),m1=(e[k]-b[k])/(e[0]-b[0])
  return mix(v,d[k],s(u))+dt*u*(1-u)*((1-u)*m0-u*m1)
 })
}
const entry=[
 [0,302,350],[.17,306,350],[.32,440,301],[.48,553,264],
 [.56,555,289],[.64,start.x+4,start.y-20],[first,start.x,start.y],[first+.1,start.x+9,start.y-22]]
const leave=[
 [last-.09,finish.x-9,finish.y-13],[last,finish.x,finish.y],
 [last+.066,finish.x+14,finish.y-6],[last+.185,finish.x+17,finish.y-34],
 [last+.31,finish.x-22,finish.y-53],[last+.49,finish.x-84,finish.y-61],
 [last+.76,finish.x-116,finish.y-51],[motionSpan,finish.x-116,finish.y-51]]

function tip(t){
 if(t<first){
  const [x,y]=spline(t,entry)
  return {x,y,h:max(0,start.y-y)*.36,w:0,down:false,i:0}
 }
 if(t>last){
  const [x,y]=spline(t,leave)
  return {x,y,h:S(last,last+.25,t)*47,w:0,down:false,i:samples.length-1}
 }
 return sample(t)
}
const poses=[
 [0,291,-24,.1],[.23,300,-22,-.2],[.47,315,-15,.54],
 [.7,332,-31,-.46],[.89,347,-26,.35],[1.04,337,-31,-.31],
 [1.24,329,-23,.61],[1.45,341,-32,-.26],[1.62,334,-28,.2],
 [1.83,347,-23,.64],[2,333,-34,-.43],[2.17,325,-27,.27],
 [2.37,331,-33,-.32],[2.54,324,-25,.39],
 [2.73,315,-30,-.25],[2.91,304,-34,.37],[last,303,-37,.07],[last+.21,288,-36,-.43],
 [last+.51,301,-20,.43],[motionSpan,308,-19,0]]

const freq=240,smooth=[],drive=[],dynamics=[]
for(let i=0;i<=Math.ceil(motionSpan*freq);i++)drive.push(tip(i/freq))
for(let i=0;i<drive.length;i++){
 let x=0,y=0,b=0
 for(let j=-70;j<=70;j++){
  const g=exp(-.5*((j+4)/24)**2)
  const p=drive[min(drive.length-1,max(0,i+j))]
  x+=p.x*g;y+=p.y*g;b+=g
 }
 smooth.push([x/b,y/b])
}
function lookup(table,t){
 const i=min(table.length-2,max(0,floor(freq*t)))
 return table[i].map((v,k)=>mix(v,table[i+1][k],clamp(freq*t-i)))
}
function soft(t){return lookup(smooth,t)}
function posture(t,p,steady=1){
 const [u,v]=soft(t),[length,deg,roll]=spline(t,poses)
 const theta=deg*PI/180
 const tx=length*cos(theta)-51*S(2.16,last+.14,t)+(u-p.x)*.86*steady
 const ty=length*sin(theta)+19*S(2.26,last+.19,t)+(v-p.y)*.91*steady
 const width=.58*(1-.108*roll*roll+.021*roll)
 const ln=sqrt(max(1,tx*tx+ty*ty-(V*width)**2))
 const angle=Math.atan2(ty,tx)-Math.atan2(V*width,ln)
 const parallel=ln/L
 const ax=parallel*cos(angle),ay=parallel*sin(angle),bx=-width*sin(angle),by=width*cos(angle)
 const xx=-cosB*ax-sinB*bx,xy=-cosB*ay-sinB*by,yx=-sinB*ax+cosB*bx,yy=-sinB*ay+cosB*by
 const matrix=[xx,xy,yx,yy,p.x-TX*xx-TY*yx,p.y-TX*xy-TY*yy]
 const project=(x,y)=>[xx*x+yx*y+matrix[4],xy*x+yy*y+matrix[5]]
 return {matrix,project,parallel,angle,roll}
}
// Two damped sections. Acceleration drives the shaft end, the finer tip trails it.
{
 const nodes=drive.map((p,i)=>{
  const f=posture(i/freq,p),a=f.project(18.7,89.1)
  return [...a,f.roll]
 })
 let h=0,v=0,k=0,w=0
 for(let i=0;i<nodes.length;i++){
  const a=nodes[max(0,i-14)],b=nodes[i],e=nodes[min(nodes.length-1,i+14)]
  const accel=(e[1]+a[1]-2*b[1]+.23*(e[0]+a[0]-2*b[0]))*(freq/14)**2
  const force=-13400*Math.tanh(accel/9400)
  v+=(force-29*v-517*h)/freq
  h+=v/freq
  w+=(407*(h-k)-25*w)/freq
  k+=w/freq
  dynamics.push([h,k-h,v])
 }
}
function rig(t,p,steady=1){
 const f=posture(t,p,steady)
 const [h,k,v]=lookup(dynamics,t)
 const a=opt[0].sway
 return {...f,bend:a*h,flick:a*k,breathe:.36*f.roll-.16*Math.tanh(v/276)}
}
function vane(x,y,bend,breath,flick,roll){
 const u=clamp((356-x)/337),k=u*u
 const drag=k*(bend*(1.48-.48*u)+flick*u*u*.81)
 const camber=y-(115-245*u+218*k)
 return [x+.26*drag-6*breath*k,y+drag+camber*u*(.28*breath-.18*roll*roll)+8*roll*sin(PI*u)]
}
const riggingPhase=t=>lookup(dynamics,t)[0]*.06



function gestures(p){
 // Light catches the wet stroke briefly, following the actual ink trajectory.
 if(q>first&&q<last+.37){
  for(const cell of cells){
   const age=q-beat(cell.end)
   if(age>=0&&age<.21)group(.34*(1-S(0,.21,age)),()=>{
    c.globalCompositeOperation='screen'
    letterRange(cell.i,cell.i+1,origin+(cell.i+.5)*pitch,baseline)
   })
  }
 }

 for(let [i,time] of accents.map(i=>[i,beats[i]])){
  const age=q-time
  if(age<0||age>.57)continue
  const [x,y]=world(strokes[i].from),h=S(0,.044,age)*(1-S(.05,.45,age))
  group(h,()=>{
   glow(x,y+3,29,26,'#e9c3ac',.5)
   star(x,y+3,7.6,'#fff5d9',-.13+age*.62)
  })
  for(let j=0;j<5;j++){
   const u=clamp(age/(.24+.06*j)),a=(j+1)*1.73
   group((1-u)*S(0,.07,age),()=>dot(x+cos(a)*(6+22*u),y-27*u+sin(a)*11*u,.84+u*.33,'#ffe8bc'))
  }
 }
 if(q>last&&q<last+.8){
  const f=clamp((q-last)/.8)
  for(let k=0;k<42;k++){
   const t=q-.009*k
   if(t<last)break
   const a=tip(t),b=tip(t-.009)
   group((1-f)*.72*(1-k/42)**1.8,()=>line(a.x,a.y,b.x,b.y,'#c6e7ff',1.37))
  }
  for(let j=0;j<43;j++){
   const [,,h,phi,w]=stars[j],t=last+.31*w
   const u=clamp((q-t)/.47)
   if(!u||u===1)continue
   const a=tip(t),x=a.x+u*(22+25*h)*cos(phi),y=a.y+u*(30*sin(phi)-16)
   group(sin(PI*u)*.78,()=>j%8===0?star(x,y,3.3,'#fff5d8',phi):dot(x,y,h+.58,'#bcddf7'))
  }
 }
}


const mist=Array.from({length:96},()=>[r(),r(),r(),r()])
function projection(edge,fade,rig){
 // The scan follows the curved shaft in quill space. The nib stays fixed.
 const {project,bend,breathe,flick,roll}=rig
 const center=x=>x<360?53+.00097*(x-116)**2:137+(x-360)*.784
 const edgePoint=(x,y)=>project(...vane(x,y,bend,breathe,flick,roll))
 const [x,y]=edgePoint(edge,center(edge))
 glow(x,y,41,34,'#94dfff',.29)
 for(let j=-8;j<=8;j++){
  const v=j/8,dx=sin(19*j+q*41)*3
  const [a,b]=edgePoint(edge+dx,center(edge)+j*(edge<365?3.4:1.65))
  line(a-8+v*4,b,a+11+v*4,b,'#b8eaff67',.62)
 }
 for(const [u,v,k,a] of mist){
  const age=(u+q*2.2)%1,ix=edge+(fade?-1:1)*age*(6+53*k)
  if(ix<9||ix>648)continue
  const [px,py]=edgePoint(ix,center(ix)+(v-.5)*(ix<365?65:28))
  const size=.58+1.45*a
  group(.86*sin(PI*age),()=>box(px,py-age*11,size,k>.78?.68:size,k>.6?'#def9ff':'#79c5ff'))
 }
}
function display(rig){
 const grow=E(.14,.6),fade=E(last+.11,last+.44)
 if(!grow||fade===1)return
 const {project,matrix,bend,breathe,flick,roll}=rig
 const edge=fade?mix(-35,684,fade):mix(684,-35,grow)
 const forming=grow<1||fade>0
 const [gx,gy]=project(218,59)
 glow(gx,gy,162,103,'#a6c7ff',.10*grow*(1-fade))
 c.save()
 c.transform(...matrix)
 if(forming){
  // A single vector clip, including subpixel strips at the moving interface.
  c.beginPath()
  c.rect(edge,-64,720-edge,490)
  for(let j=0;j<132;j++){
   const length=1+10*(.5+.5*sin(j*1.73+q*51))
   c.rect(edge-length,-40+j*3.3,length+.05,1.15)
  }
  c.clip()
 }
 c.lineJoin=c.lineCap='round'
 pen(bend,breathe,flick,roll)
 c.restore()
 if(forming)group(sin(PI*(fade||grow)),()=>projection(edge,fade,rig))
 group(E(.38,.76)*(1-E(last+.12,last+.4)),()=>{
  const [x,y]=project(420,175),f=.5+.5*cos(3*q+riggingPhase(q))
  glow(x,y,16,15,'#88c7ff',.33*f)
  star(x,y,1.35+2.7*f,'#ecfbff',.18)
  const [a,b]=project(...vane(167,43,bend,breathe,flick,roll))
  star(a,b,1+3.2*(1-f),'#ffffed',.36)
 })
}

const ice='#b5dcf7',silver='#99b5d1',phosphor='#92d3fa'
const background=design(1,1)
function backdrop(w,h,ratio){
 const pw=Math.round(w*ratio),ph=Math.round(h*ratio)
 if(background.width!==pw||background.height!==ph){
  background.width=pw;background.height=ph
  const dest=c
  c=background.getContext('2d')
  c.scale(ratio,ratio)
  box(0,0,w,h,'#070e1c')
  glow(w*.53,h*.48,w*.69,h*.76,'#183655',.65)
  glow(w*.79,h*.17,w*.38,h*.55,'#1d4366',.31)
  const gap=clamp(min(w/1200,h/640)-1)*8+28
  c.fillStyle='#a3cee821'
  for(let y=h/2%gap;y<h;y+=gap)for(let x=w/2%gap;x<w;x+=gap)c.fillRect(x,y,1.14,1.14)
  c=dest
 }
 c.drawImage(background,0,0)
}
function print(str,x,y,px,color,align='left'){
 c.save();c.fillStyle=color;c.font=px+'px '+family;c.textAlign=align;c.fillText(str,x,y);c.restore()
}
function observatory(x,y){
 c.save()
 c.translate(x,y)
 glow(0,0,31,31,'#83cdff',.23)
 c.strokeStyle='#99cef5';c.lineWidth=.94
 c.beginPath();c.ellipse(0,0,22,7,-.57,0,TAU);c.stroke()
 c.beginPath();c.arc(0,0,14,-1.28,1.03);c.stroke()
 c.beginPath();c.arc(0,0,14,1.9,4.17);c.stroke()
 star(0,0,10,'#d2edf9')
 dot(17,-11,1.65,'#e3f6ff')
 c.restore()
}

function bindCover(){
 const g=binding.getContext('2d')
 const cloth=g.createLinearGradient(0,0,556,0)
 for(let [p,v] of [[0,'#494258'],[.018,'#898190'],[.045,'#615b6c'],[.3,'#89847c'],[.77,'#777274'],[.98,'#6e6674'],[1,'#4e495e']])cloth.addColorStop(p,v)
 g.fillStyle=cloth;g.fillRect(0,0,556,750)
 const foil=g.createLinearGradient(0,0,556,0)
 for(let [p,v] of [[0,'#73644f'],[.24,'#ded1a9'],[.57,'#ae9f7f'],[.85,'#f1e3bb'],[1,'#84745d']])foil.addColorStop(p,v)
 g.fillStyle=foil
 for(let y of [4,10,737,745])g.fillRect(3,y,550,1.7)
 g.drawImage(files[0],0,0,556,750)
}
function front(t,detail){
 b.drawImage(binding,0,0)
 function item(j,x,y,n,p){b.save();b.globalAlpha=S(.04*j,.55+.1*j,detail);b.translate(x,y);b.rotate(t*T/p);b.drawImage(files[j],-n/2,-n/2,n,n);b.restore()}
 item(1,277,375,304,18);item(2,277,375,248,26);item(3,182,265,120,68);item(4,362,439,120,-12)
 b.save();b.globalAlpha=S(.24,.78,detail)
 for(let i=0;i<54;i++){let a=i*T/54+t*T/42;b.fillStyle='#eefaff';b.beginPath();b.arc(277+139*cos(a),375+139*sin(a),i%3?1.38:2.75,0,T);b.fill()}
 b.restore()
}

const printed=Array.from(command,(_,i)=>i).filter(i=>i<beginTitle),visible=[]
const arrivals=Array.from(command,(letter,i)=>{
 if(i<beginTitle)return .073+i*.031+(i>=7?.037:0)+(i>=11?.047:0)

 if(letter!==' ')return beat(cells.find(cell=>cell.i===i).end)
 const left=beat(cells.find(cell=>cell.i===i-1).end)
 const right=beat(cells.find(cell=>cell.i===i+1).at)
 return mix(left,right,.46)
})
const countAt=t=>arrivals.filter(at=>at<=t+1e-6).length
function termCursor(x,y,opacity=1){
 group(opacity,()=>{
  glow(x+pitch/2,y,33,43,'#8cc9ff',.19)
  box(x+1,y-16,pitch-2,33,phosphor)
 })
}
function directory(){
 observatory(83,67)
 print('philia@δ-me13',118,76,27,ice)
 print('PowerShell',1135,76,23,silver,'right')
 line(66,103,1135,103,grad(66,103,1135,103,'#9acdf552','#80c9fa19','#9acdf541'),.95)
}
const prompt='PS D:'+slash+'> '
function drawQuill(p){
  const rigging=rig(q,p)
  const lift=clamp(p.h/13)
  const ink=E(first-.11,first+.02)*(1-E(last,last+.14))
  group(ink,()=>{
   glow(p.x+4,p.y+p.h+3,26+lift*17,6+lift*5,'#070613',.6)
   glow(p.x,p.y+p.h,22,16,'#efcca6',(.45+.28*p.w/5)*(1-lift)*opt[0].light)
  })
  gestures(p)
  display(rigging)
  group(E(.27,.55)*(1-E(last+.12,last+.42)),()=>{
   dot(p.x,p.y,1.43,'#fff8cf')
   star(p.x,p.y,2.2+1.65*ink*(1-lift),'#fffad5',.15)
  })
}
const binding=design(556,750),book=design(556,750)
const b=book.getContext('2d'),T=TAU
const blocks=Array.from({length:128},()=>[r(),r(),r(),r()])
function morphAt(t,target){
 const flight=S(3.22,4.04,t),open=S(3.34,4.12,t),arc=sin(PI*flight)
 const glide=target?S(4.18,4.76,t):0
 const x=mix(origin+pitch*(command.length+.5),W/2,flight)
 const y=mix(350,H/2,flight)-arc*43
 const w=mix(pitch-2,317,open),h=mix(33,428,open)+arc*10
 return {
  x:target?mix(x,target.x,glide):x,y:target?mix(y,target.y,glide):y,
  w:target?mix(w,target.w,glide):w,h:target?mix(h,target.h,glide):h,
  turn:-.077*arc,detail:S(3.48,4.18,t),open
 }
}
function reticle(w,h){
 const lock=E(3.32,3.93),pad=12+26*(1-lock)
 const a=w/2+pad,b=h/2+pad,len=9+9*lock
 group(E(3.31,3.68)*(1-E(4.1,4.46)),()=>{
  for(const side of [-1,1]){
   for(const end of [-1,1]){
    const x=a*side,y=b*end
    line(x,y,x-side*len,y,'#bbdefb',1)
    line(x,y,x,y-end*len,'#bbdefb',1)
    line(x-side*(len+4),y,x-side*(a-14),y,'#91bbe137',.75)
   }
   for(let j=-3;j<=3;j++){
    const y=j*6,l=j===0?12:4
    line(side*a,y,side*(a+l),y,j===0?'#d6edff':'#82c4f388',.8)
   }
   dot(0,side*b,1.6,'#cef2ff')
  }
 })
}
function develop(w,h,detail){
 const ridge=-h/2+(h+68)*detail-34
 // A faint base impression, then a moving band of individually resolved cells.
 const left=-w/2,top=-h/2
 group(.34*detail,()=>c.drawImage(binding,left,top,w,h))
 c.save()
 c.beginPath()
 c.rect(left,top,w,max(0,ridge-20-top))
 const step=w/23
 for(let j=0;j<23;j++){
  const y=ridge-20+blocks[j][2]*31
  c.rect(left+step*j,ridge-21,step+.15,y-ridge+21)
 }
 c.clip()
 c.drawImage(book,left,top,w,h)
 c.restore()
 glow(0,ridge,w*.87,40,'#75befd',.36)
 line(left,ridge,-left,ridge,'#b6ecffab',.88)
 for(const [u,v,k,z] of blocks){
  const x=left+w*u,y=ridge+(v-.35)*57
  const size=.8+k*k*6
  box(x,y,size,size,z>.73?'#c9f6ffac':z>.32?'#70bbfa73':'#4f93f541')
 }
}
function transformCursor(target){
 if(q<last)return
 const {x,y,w,h,turn,detail,open}=morphAt(q,target)
 group(E(last,last+.06),()=>{
  move(x,y,1,turn)
  const pulse=sin(PI*detail)
  glow(0,0,33+w,43+h*.89,'#66b5ff',.19+.16*pulse)
  reticle(w,h)
  group(detail,()=>glow(0,h*.516,w*.66,21,'#010814',.9))
  c.save()
  c.beginPath();c.rect(-w/2,-h/2,w,h);c.clip()
  if(detail<1){
   box(-w/2,-h/2,w,h,phosphor)
   group(E(3.31,3.72),()=>{
    box(-w/2,-h/2,w,h,grad(0,-h/2,0,h/2,'#265884','#112741','#081428'))
    c.strokeStyle='#80c6ed69';c.lineWidth=.8
    for(const f of [.23,.36,.41]){
     c.beginPath();c.arc(0,0,w*f,0,TAU);c.stroke()
    }
    star(0,0,open*23,'#c9eaff')
   })
  }
  if(detail>0){
   front(q-3.25,detail)
   if(detail<1)develop(w,h,detail)
   else c.drawImage(book,-w/2,-h/2,w,h)
  }
  c.restore()
  group(pulse,()=>{
   for(const [u,v,k,z] of blocks){
    const t=(v+q*.88)%1
    const dx=(u<.5?-1:1)*(w/2+(1-t)**2*(6+41*z))
    const dy=h*(u*2%1-.5)+10*(1-t)
    const size=.5+k*k*2.7
    group(sin(PI*t),()=>box(dx,dy,size,size,'#94dcffb5'))
   }
  })
  group(sin(PI*E(3.91,4.53)),()=>{
   glow(0,0,83,91,'#b9e6ff',.38)
   star(0,0,19,'#e5fdff',.12)
  })
 })
}
function scene(target){
 const count=countAt(q)
 const p=tip(q)
 if(q<3.72){
  drawInk(q)
  group(1-E(3.23,3.63),directory)
  group(1-E(3.23,3.53),()=>{
   for(let i=0;i<prompt.length;i++)terminalText(prompt[i],origin+(i+.5-prompt.length)*pitch,baseline,i<2?ice:silver)
  })
  const start=origin+beginTitle*pitch
  const end=min(origin+endTitle*pitch,max(start,p.x))
  if(q>first)group(1-E(3.23,3.52),()=>{
   glow((start+end)/2,350,(end-start)*.64+12,44,'#f3bca6',.106)
   for(let i=beginTitle;i<min(count+1,endTitle);i++){
    if(command[i]===' ')continue
    glow(origin+(i+.5)*pitch,350,21,23,'#f9c9b2',.13)
   }
  })
  if(q<3.24)letterRange(0,command.length,origin+command.length*pitch/2,baseline)
  else for(let i=0;i<command.length;i++){
   const delay=(1-i/command.length)*.25
   group(1-E(3.24+delay,3.45+delay),()=>letterRange(i,i+1,origin+(i+.5)*pitch,baseline))
  }
  const x=origin+pitch*count
  if(q<first)termCursor(x,350,1-E(.61,first))
  else if(q<last)box(x,366,pitch-1,1.45,'#a4d7f4bb')
 }
 transformCursor(target)
 if(q<3.63)drawQuill(p)
}

// END SHARED RENDERER
  bindCover()
  const drawAt = (sec) => {
    q = playTime(sec)
    c = ctx
    c.setTransform(1,0,0,1,0,0)
    c.globalAlpha = 1
    c.lineCap = c.lineJoin = 'round'
    backdrop(stage.vpW, stage.vpH, dpr)
    c.setTransform(dpr * stage.scale, 0, 0, dpr * stage.scale, dpr * stage.offsetX, dpr * stage.offsetY)
    c.save()
    scene(mapTargetToStage(landingTarget,stage))
    c.restore()
  }

  diag.loadMs = Math.max(0, Math.round((nowMs() - startedAt) * 10) / 10)
  drawAt(0)
  diag.frames = 1
  if (typeof opts.onFirstFrame === 'function') opts.onFirstFrame({ ...diag })

  const settleStart = nowMs()
  const settleMaxMs = Number.isFinite(opts.settleMaxMs) ? opts.settleMaxMs : 650
  let settled = opts.settleGate === false
  let prevRafAt = null
  let smoothStreak = 0
  let lastTickAt = null
  let lastSubmitAt = null
  let frameCostSum = 0
  let elapsed = 0

  const stop = () => {
    if (stopped) return
    stopped = true
    if (rafId && cancelFrame) { try { cancelFrame(rafId) } catch { /* ignore */ } rafId = 0 }
    for (const id of timers) { try { clearTimer(id) } catch { /* ignore */ } }
    timers.clear()
    for (const cv of offscreenCanvases) { try { cv.width = 0; cv.height = 0 } catch { /* ignore */ } }
    offscreenCanvases.length = 0
  }

  const tick = (now) => {
    rafId = 0
    if (stopped) return
    try {
      const cur = Number.isFinite(now) ? now : nowMs()
      if (!settled) {
        if (prevRafAt !== null) {
          const gap = cur - prevRafAt
          smoothStreak = gap <= 34 ? smoothStreak + 1 : 0
        }
        prevRafAt = cur
        const waited = cur - settleStart
        if (smoothStreak >= 2 || waited >= settleMaxMs) {
          settled = true
          diag.settleMs = Math.max(0, Math.round(waited))
          lastTickAt = cur
          lastSubmitAt = cur
        } else {
          if (requestFrame) rafId = requestFrame(tick)
          return
        }
      }
      // 120Hz/144Hz 高刷屏下锁 60fps 节奏（>=13.5ms），避免冷启动期间向 GPU 队列灌入双倍帧导致抖动
      if (lastSubmitAt !== null && cur - lastSubmitAt < 13.5) {
        if (requestFrame) rafId = requestFrame(tick)
        return
      }
      if (lastTickAt === null) lastTickAt = cur
      const rawGap = Math.max(0, cur - lastTickAt)
      if (rawGap > 0) {
        const roundedGap = Math.round(rawGap * 10) / 10
        if (roundedGap > diag.maxRafGapMs) diag.maxRafGapMs = roundedGap
        if (rawGap > 36) diag.jankFrames += 1
      }
      elapsed = Math.min(D, elapsed + Math.max(0, Math.min(48, rawGap)) * 0.001)
      lastTickAt = cur
      lastSubmitAt = cur
      const frameStart = nowMs()
      drawAt(elapsed)
      const frameCost = Math.max(0, nowMs() - frameStart)
      frameCostSum += frameCost
      diag.frames += 1
      diag.maxFrameMs = Math.max(diag.maxFrameMs, Math.round(frameCost * 10) / 10)
      diag.avgFrameMs = Math.round((frameCostSum / diag.frames) * 10) / 10
      const hasWelcomeTarget = !!mapTargetToStage(landingTarget, stage)
      if (elapsed >= D) {
        later(() => {
          if (stopped) return
          diag.status = 'done'
          diag.reason = 'complete'
          diag.handoff = hasWelcomeTarget ? 'welcome' : 'open-book'
          stop()
          if (typeof opts.onComplete === 'function') opts.onComplete({ ...diag })
        }, hasWelcomeTarget ? 80 : 100)
        return
      }
      if (requestFrame) rafId = requestFrame(tick)
    } catch (err) {
      const msg = 'dark-tick:' + String(err && err.message || err)
      diag.error = msg
      diag.status = 'done'
      diag.reason = 'error'
      stop()
      if (typeof opts.onError === 'function') opts.onError(msg, { ...diag })
    }
  }
  const setTarget = (target) => {
    if (target && Number.isFinite(target.cx) && Number.isFinite(target.cy) && target.w > 20 && target.h > 20) {
      landingTarget = { cx: target.cx, cy: target.cy, w: target.w, h: target.h }
    }
  }
  const resize = (vpW, vpH, nextDpr) => {
    if (stopped) return
    if (Number.isFinite(nextDpr) && nextDpr > 0) dpr = Math.min(1.25, Math.max(1, nextDpr))
    stage = computeStageTransform(vpW, vpH, 1200, 640)
    try {
      canvas.width = Math.round(stage.vpW * dpr)
      canvas.height = Math.round(stage.vpH * dpr)
    } catch { /* ignore */ }
  }
  if (requestFrame) rafId = requestFrame(tick)
  return { stop, setTarget, resize }
}
