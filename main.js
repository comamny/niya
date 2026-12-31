'use strict';
const {cols,rows,cw,ch,w:W,h:H,fps,n:N,segLen,chars,colors}=META, CELLS=cols*rows;
const $=id=>document.getElementById(id);

// ---------- frame data: gzip + XOR delta, one segment decoded at a time ----------
const cache=new Map();
async function decode(s){
  const bin=Uint8Array.from(atob(SEG[s].d),c=>c.charCodeAt(0));
  const buf=new Uint8Array(await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  const F=CELLS*3;
  for(let i=F;i<buf.length;i++) buf[i]^=buf[i-F];
  return buf;
}
function segment(s){
  if(!cache.has(s)){
    cache.set(s,decode(s));
    for(const k of cache.keys()) if(Math.abs(k-s)>1) cache.delete(k);
  }
  return cache.get(s);
}

// ---------- three.js ----------
const renderer=new THREE.WebGLRenderer({canvas:$('c'),antialias:false,preserveDrawingBuffer:true});
renderer.setPixelRatio(1); renderer.setSize(W,H,false);
const scene=new THREE.Scene(), cam=new THREE.Camera();
const quad=new THREE.Mesh(new THREE.PlaneGeometry(2,2)); quad.frustumCulled=false; scene.add(quad);
const target=(w,h)=>new THREE.WebGLRenderTarget(w,h,{depthBuffer:false});
const mat=(uniforms,frag)=>new THREE.ShaderMaterial({uniforms,depthTest:false,depthWrite:false,
  vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',fragmentShader:frag});
function pass(m,out){quad.material=m; renderer.setRenderTarget(out); renderer.render(scene,cam);}
function dataTex(data,w,h){const t=new THREE.DataTexture(data,w,h); t.needsUpdate=true; return t;}

// glyph atlas rendered by the original pygame renderer (pixel exact)
const atlas=new THREE.DataTexture(Uint8Array.from(atob(ATLAS),c=>c.charCodeAt(0)),cw*chars.length,ch,THREE.RedFormat);
atlas.unpackAlignment=1; atlas.needsUpdate=true;

const pal=new Uint8Array(colors.length*4);
colors.forEach((c,i)=>pal.set([...c,255],i*4));
const cells=new Uint8Array(CELLS*4), cellTex=dataTex(cells,cols,rows);

const glyph=mat({cells:{value:cellTex},atlas:{value:atlas},pal:{value:dataTex(pal,colors.length,1)},prev:{value:null}},`
uniform sampler2D cells,atlas,pal,prev;
void main(){
  ivec2 p=ivec2(int(gl_FragCoord.x),${H-1}-int(gl_FragCoord.y));
  ivec2 g=p/ivec2(${cw},${ch});
  vec3 col=vec3(0.);
  if(g.x<${cols}&&g.y<${rows}){
    vec4 c=texelFetch(cells,g,0);
    int chr=int(c.r*255.+.5), tag=int(c.g*255.+.5);
    float m=texelFetch(atlas,ivec2(chr*${cw}+p.x%${cw},p.y%${ch}),0).r;
    col=m*texelFetch(pal,ivec2(tag,0),0).rgb*min(1.,c.b*255./63.);
  }
  // trail: previous frame faded to 0.30, combined with BLEND_MAX
  gl_FragColor=vec4(max(col,texelFetch(prev,ivec2(gl_FragCoord.xy),0).rgb*(76./255.)),1.);
}`);

let trail=[target(W,H),target(W,H)];
// downsample (box), then separable gaussian
const down=mat({src:{value:null},k:{value:4}},`
uniform sampler2D src; uniform float k;
void main(){
  ivec2 o=ivec2((gl_FragCoord.xy-.5)*k); vec3 s=vec3(0.); int n=int(k);
  for(int y=0;y<n;y++)for(int x=0;x<n;x++) s+=texelFetch(src,min(o+ivec2(x,y),textureSize(src,0)-1),0).rgb;
  gl_FragColor=vec4(s/(k*k),1.);
}`);
const blur=mat({src:{value:null},dir:{value:new THREE.Vector2()},sigma:{value:1}},`
uniform sampler2D src; uniform vec2 dir; uniform float sigma;
void main(){
  vec2 sz=vec2(textureSize(src,0)); vec3 s=vec3(0.); float t=0.; int r=int(ceil(sigma*3.));
  for(int i=-r;i<=r;i++){float g=exp(-float(i*i)/(2.*sigma*sigma)); s+=g*texture2D(src,(gl_FragCoord.xy+dir*float(i))/sz).rgb; t+=g;}
  gl_FragColor=vec4(s/t,1.);
}`);
const levels=[[4,1],[8,2],[16,3]].map(([k,sigma])=>({k,sigma,a:target(W/k|0,H/k|0),b:target(W/k|0,H/k|0)}));
const final=mat({art:{value:null},g1:{value:levels[0].a.texture},g2:{value:levels[1].a.texture},g3:{value:levels[2].a.texture},flash:{value:0},fade:{value:1}},`
uniform sampler2D art,g1,g2,g3; uniform float flash,fade;
void main(){
  vec2 uv=gl_FragCoord.xy/vec2(${W}.,${H}.);
  vec3 c=texture2D(art,uv).rgb;
  c+=texture2D(g1,uv).rgb*min(1.,.75*(1.+1.2*flash));
  c+=texture2D(g2,uv).rgb*min(1.,.45*(1.+2.2*flash));
  c+=texture2D(g3,uv).rgb*min(1.,1.6*flash);
  c+=vec3(1.,.97,.92)*.22*flash;
  gl_FragColor=vec4(min(c,1.)*fade,1.);
}`);

// advance the trail by one frame
function step(buf,f){
  const o=(f%segLen)*CELLS*3;
  for(let i=0;i<CELLS;i++){cells[i*4]=buf[o+i]; cells[i*4+1]=buf[o+CELLS+i]; cells[i*4+2]=buf[o+2*CELLS+i]; cells[i*4+3]=255;}
  cellTex.needsUpdate=true;
  glyph.uniforms.prev.value=trail[0].texture; pass(glyph,trail[1]); trail.reverse();
}
function present(f){
  const art=trail[0].texture, fx=SEG[f/segLen|0].fx, j=(f%segLen)*2;
  for(const L of levels){
    down.uniforms.src.value=art; down.uniforms.k.value=L.k; pass(down,L.a);
    blur.uniforms.sigma.value=L.sigma;
    blur.uniforms.src.value=L.a.texture; blur.uniforms.dir.value.set(1,0); pass(blur,L.b);
    blur.uniforms.src.value=L.b.texture; blur.uniforms.dir.value.set(0,1); pass(blur,L.a);
  }
  final.uniforms.art.value=art; final.uniforms.flash.value=fx[j]; final.uniforms.fade.value=fx[j+1];
  pass(final,null);
}

// ---------- playback ----------
let t=0, shown=-1, playing=true, last=performance.now(), busy=false;
$('seek').max=N-1;
async function show(f){
  busy=true;
  let from=shown+1;
  if(f<shown||f>shown+6){ // jumped: rebuild the trail from 6 earlier frames
    from=Math.max(0,f-6);
    for(const r of trail){renderer.setRenderTarget(r); renderer.clear();}
  }
  for(let k=from;k<=f;k++) step(await segment(k/segLen|0),k);
  present(f); shown=f; busy=false;
  if((f%segLen)>segLen-60 && f+60<N) segment((f/segLen|0)+1);
  $('seek').value=f; $('time').textContent=(f/fps).toFixed(1)+' s'; $('msg').hidden=true;
}
function loop(now){
  if(playing&&shown>=0) t+=Math.min(.1,(now-last)/1000);
  last=now; if(t>=N/fps) t=0;
  const f=Math.min(N-1,Math.floor(t*fps));
  if(f!==shown&&!busy) show(f).catch(e=>{$('msg').hidden=false; $('msg').textContent='خطا: '+e.message;});
  requestAnimationFrame(loop);
}
const toggle=()=>{playing=!playing; $('play').textContent=playing?'⏸':'▶';};
const jump=s=>{t=Math.max(0,Math.min((N-1)/fps,s));};
$('play').onclick=toggle;
$('seek').oninput=e=>jump(e.target.value/fps);
$('full').onclick=()=>document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen();
addEventListener('keydown',e=>{
  if(e.code==='Space'){e.preventDefault(); toggle();}
  else if(e.code==='KeyR') jump(0);
  else if(e.code==='ArrowRight'){e.preventDefault(); jump(t+3);}
  else if(e.code==='ArrowLeft'){e.preventDefault(); jump(t-3);}
  else if(e.code==='KeyS') $('c').toBlob(b=>{const a=document.createElement('a'); a.href=URL.createObjectURL(b); a.download=`frame_${shown}.png`; a.click();});
});
requestAnimationFrame(loop);
