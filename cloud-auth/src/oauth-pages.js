// Server-rendered HTML views for DS Bot Cloud Auth OAuth 2.0 / OIDC authorization flows.
// All dynamic strings are strictly HTML-escaped. Consent/login/error pages emit zero JavaScript;
// only the mobile handoff page optionally attaches a static, per-request nonce-locked script.

const SCOPE_DESCRIPTIONS = Object.freeze({
  openid: 'Verify your DS Bot account ID (sub)',
  profile: 'Read your display name and avatar',
  email: 'Read your verified email address (if available)',
})

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/

export function htmlResponse(html, { status = 200, redirectOrigin = null, scriptNonce = null, extraHeaders = {} } = {}) {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'"
  const safeNonce = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce) ? scriptNonce : null
  const csp = [
    "default-src 'none'",
    ...(safeNonce ? [`script-src 'nonce-${safeNonce}'`] : []),
    "style-src 'unsafe-inline'",
    'img-src https:',
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ')

  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    // Use same-origin (not no-referrer) so browsers send the real Origin header on same-origin
    // consent form POSTs instead of "Origin: null", while still stripping Referer cross-origin.
    'referrer-policy': 'same-origin',
    'content-security-policy': csp,
  })
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers.set(k, String(v))
  }
  return new Response(html, { status, headers })
}

// DS Bot's sculptural Whale mark (authentic geometry & 3D shading layers from ds-bot/src/shared/characters.js).
const WHALE_BODY_PATH = 'M65.3 20.9l5.1 .1 4.8 .9 4.8 1.7 4.3 2.3 3.8 3.1 3 3.4 2.3 3.8 1.6 4.3 .9 4.3 0 4.8-.8 4.8-1.4 4.3-2.3 4.3-3.2 4.3-3.4 3.3-4.3 3.1-7.2 3.5-7.6 1.7-7.2 .1-9.6-1.6-3.3-1-2.9-1.7-8.8-8.9-6-4.7-3.3-.5-7.7 1.1-4.8-.1-4.7-1.2-1.9-1.2-1-1-.5-1.5 .4-1.4 1.1-1.3 1.9-1.3 4.7-1.5 7.7-.6 1.1-.5 .7-1 0-1.4-2.8-7.2-1.2-5.3-.1-4.3 .4-1.4 .9-1.2 1.9-.2 2 1 2.2 2.3 2.2 3.4 3.2 7.6 1.9 9.7 .5-.1 1.1-7.2 1.8-4.8 3.2-5.2 3.9-4.3 4.9-3.9 5.6-2.9 5.8-1.9z'
const WHALE_BELLY_PATH = 'M93.3 55.8l1-.3 .1 1.2-2.4 5.3-3.4 4.8-3.8 3.8-4.8 3.4-5.7 2.8-4.8 1.5-4.8 .4 20.1-17.4 5.2-3.7z'
const WHALE_SHADE_PATH = 'M88.6 29.5l2.4 2.9 1.9 2.8 2.4 6.3 .5 3.3 .1 5.3-1.5 6.6-1.9 4.3-2 3.3-4.8 5.4-5.7 4.3-7.2 3.3-6.2 1.5-6.7 .1-3.3-.2-9.6-1.8-3.3-1.5-2.4-1.9-8.6-8.9-5.3-3.9-3.3-.1-2.9 .2-3.3 .8-5.8 0-4.3-1-2.9-1.9 .6-.6 3.8-1.3 10.5-2.5 4.3 .9 1.4-.1 2.2-1.7 .5-1.4-.3-1.5-1.2-1.4-2.2-1.4-1.2-1.9-.6-12 .4-3.3 .5-.5 2.9 3.8 2.4 4.8 1.9 5.7 .7 5.8 .7 2.8 2.1 2.4 2.7 5.5 3.8 4.3 2.9 2.2 3.3 1 3.4-.4 6.2-3 7.1-4.5 7.3-5.6 6.6-5.9 5.9-6.5 3.7-5.3 1.7-4.2 .1-2.9z'
const WHALE_LIGHT_PATH = 'M55.6 22.8l1.9-.3 1.5 .3 .6 1 .1 .9-2 4.3-3.8 5.3-5.8 6.2-5.4 4.4-4.8 2.3-1.4 0-1.2-.5-.8-1.9 .5-3.3 2.5-4.8 3.3-4.3 2.4-2.4 5.3-3.9zM19.3 28.1l-1.4 2 .3-1.1zM21.7 49.1l.6 .5-.3 .5-.8 0zM35.8 52l1.2-.4 .9 .7 .7 1.6-.4 .9-1.2 .1-2.6-.5zM7.2 52.9l-2.9 2.9 1.2-1.6z'

function renderMiniWhale(size = 22) {
  return `<svg class="brand-whale" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
    <defs>
      <mask id="dsb-mini-eyes">
        <rect width="100" height="100" fill="#fff"/>
        <g transform="translate(72.5 48.4) rotate(-15.8)"><rect x="-4.65" y="-11.5" width="9.3" height="23" rx="4.65" fill="#000"/></g>
        <g transform="translate(85.6 43.4) rotate(-21.2)"><rect x="-3.5" y="-11.45" width="7" height="22.9" rx="3.5" fill="#000"/></g>
      </mask>
    </defs>
    <g mask="url(#dsb-mini-eyes)">
      <path d="${WHALE_BODY_PATH}" fill="var(--accent)"/>
      <path d="${WHALE_BELLY_PATH}" fill="#ffffff" fill-opacity="0.92"/>
    </g>
  </svg>`
}

function renderHeroWhale({ muted = false, interactive = false } = {}) {
  const wrapCls = `whale-hero${interactive ? ' whale-interactive' : ''}${muted ? ' whale-muted' : ''}`
  const wrapAttrs = interactive ? ' id="dsb-whale" role="button" tabindex="-1" aria-label="DS Bot"' : ''
  const svgA11y = interactive ? ' aria-hidden="true"' : ' role="img" aria-label="DS Bot"'
  const eyesAttr = interactive ? ' id="dsb-eyes"' : ''
  const tiltAttr = interactive ? ' id="dsb-whale-tilt"' : ''
  const shadowAttr = interactive ? ' id="dsb-whale-shadow"' : ''
  return `<div class="${wrapCls}"${wrapAttrs}>
    <div class="whale-float">
      <div class="whale-tilt"${tiltAttr}>
        <svg class="whale-svg" viewBox="0 0 100 100"${svgA11y}>
          <defs>
            <linearGradient id="dsb-whale-vol" x1="18%" y1="12%" x2="82%" y2="88%">
              <stop offset="0%" stop-color="${muted ? 'var(--muted-whale-top)' : 'var(--whale-top)'}"/>
              <stop offset="100%" stop-color="${muted ? 'var(--muted-whale-bot)' : 'var(--whale-bot)'}"/>
            </linearGradient>
            <mask id="dsb-whale-eyes" maskUnits="userSpaceOnUse" x="-20" y="-20" width="140" height="140">
              <rect x="-20" y="-20" width="140" height="140" fill="#fff"/>
              <g${eyesAttr}>
                <g class="whale-eye-open">
                  <g class="whale-eye" transform="translate(72.5 48.4) rotate(-15.8)"><rect x="-4.65" y="-11.5" width="9.3" height="23" rx="4.65" fill="#000"/></g>
                  <g class="whale-eye" transform="translate(85.6 43.4) rotate(-21.2)"><rect x="-3.5" y="-11.45" width="7" height="22.9" rx="3.5" fill="#000"/></g>
                </g>
                <g class="whale-eye-happy">
                  <g transform="translate(72.5 49.4) rotate(-15.8)"><path d="M-5.2 2.4 Q0 -6.4 5.2 2.4" fill="none" stroke="#000" stroke-width="4.4" stroke-linecap="round"/></g>
                  <g transform="translate(85.6 44.4) rotate(-21.2)"><path d="M-4.1 2.2 Q0 -5.6 4.1 2.2" fill="none" stroke="#000" stroke-width="4.0" stroke-linecap="round"/></g>
                </g>
              </g>
            </mask>
          </defs>
          <g mask="url(#dsb-whale-eyes)">
            <path d="${WHALE_BODY_PATH}" fill="url(#dsb-whale-vol)"/>
            <path d="${WHALE_SHADE_PATH}" fill="#0d1b6e" fill-opacity="0.16"/>
            <path d="${WHALE_LIGHT_PATH}" fill="#ffffff" fill-opacity="0.28"/>
            <path d="${WHALE_BELLY_PATH}" fill="#ffffff" fill-opacity="0.94"/>
          </g>
        </svg>
      </div>
    </div>
    <div class="whale-floor"${shadowAttr} aria-hidden="true"></div>
  </div>`
}

// 100% static interactive script: subtle 3D optical dot-matrix field coordinated with Whale gaze,
// parallax tilt, grounded floor shadow, happy smile-squint, and one-tap callback copy.
// Zero dynamic data interpolated; protected by per-request cryptographic CSP nonce.
const HANDOFF_INTERACTIVE_SCRIPT = `(function(){
  var shell=document.querySelector('.portal');
  var canvas=document.getElementById('dsb-fx');
  var whale=document.getElementById('dsb-whale');
  var whaleTilt=document.getElementById('dsb-whale-tilt');
  var whaleEyes=document.getElementById('dsb-eyes');
  var whaleFloor=document.getElementById('dsb-whale-shadow');
  var cta=document.querySelector('a.cta-primary');
  var copyBtn=document.getElementById('dsb-copy-btn');
  var cbBox=document.getElementById('dsb-callback-box');
  var reduceMotion=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var darkQuery=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');
  var triggerWave=null;
  var happyTimer=0;

  function isDark(){
    if(document.documentElement.dataset.theme==='dark')return true;
    if(document.documentElement.dataset.theme==='light')return false;
    return !!(darkQuery&&darkQuery.matches);
  }

  function showHappy(ms){
    if(!whale)return;
    whale.classList.add('is-happy');
    clearTimeout(happyTimer);
    happyTimer=setTimeout(function(){whale.classList.remove('is-happy');},ms||820);
  }

  function pokeWhale(withSmile){
    if(!whale)return;
    whale.classList.remove('is-poked');
    void whale.offsetWidth;
    whale.classList.add('is-poked');
    if(withSmile)showHappy(820);
  }

  function blinkWhale(){
    if(!whale||reduceMotion||whale.classList.contains('is-happy'))return;
    whale.classList.remove('is-blinking');
    void whale.offsetWidth;
    whale.classList.add('is-blinking');
  }

  var ctx=canvas&&canvas.getContext?canvas.getContext('2d'):null;
  if(ctx){
    var hasEllipse=typeof ctx.ellipse==='function';
    var w=0,h=0,dpr=1,gap=26,lensR=175;
    var lx=0,ly=0,tx=0,ty=0;
    var strength=0.42,targetStrength=0.42;
    var eyeX=0,eyeY=0,bodyX=0,bodyY=0,bodyRot=0;
    var pointerActive=false,pointerDown=false,ctaHover=false;
    var waves=[];
    var rafId=0;
    var blinkTimer=0;

    function anchorPos(){
      if(whale){
        var r=whale.getBoundingClientRect();
        if(r.width>0)return {x:r.left+r.width/2,y:r.top+r.height*0.46};
      }
      return {x:w*0.5,y:h*0.34};
    }

    function resize(){
      dpr=Math.min(window.devicePixelRatio||1,2);
      w=window.innerWidth||390;
      h=window.innerHeight||740;
      gap=w<640?22:(w>1500?28:25);
      lensR=Math.min(190,Math.max(138,Math.min(w,h)*0.31));
      canvas.width=Math.round(w*dpr);
      canvas.height=Math.round(h*dpr);
      canvas.style.width=w+'px';
      canvas.style.height=h+'px';
      ctx.setTransform(dpr,0,0,dpr,0,0);
      if(!pointerActive){
        var a=anchorPos();
        tx=a.x;ty=a.y;
        if(lx===0&&ly===0){lx=tx;ly=ty;}
      }
    }

    function spawnWave(x,y,opts){
      if(reduceMotion)return;
      opts=opts||{};
      if(waves.length>4)waves.shift();
      waves.push({
        x:x,y:y,
        r:0,
        maxR:opts.maxR||Math.max(w,h)*0.6,
        speed:opts.speed||5.6,
        band:opts.band||56,
        amp:opts.amp||0.52,
        green:!!opts.green
      });
    }

    function scheduleBlink(){
      clearTimeout(blinkTimer);
      if(reduceMotion||!whale)return;
      blinkTimer=setTimeout(function(){
        if(!document.hidden)blinkWhale();
        scheduleBlink();
      },4200+Math.round(Math.random()*3000));
    }

    function updateWhale(a,t){
      if(!whale)return;
      var lookX=0,lookY=0,leanX=0,leanY=0,leanRot=0;
      if(!reduceMotion){
        var gx=lx-a.x,gy=ly-a.y;
        if(ctaHover&&cta){
          var cr=cta.getBoundingClientRect();
          gx=(cr.left+cr.width/2)-a.x;
          gy=(cr.top+cr.height/2)-a.y;
        }
        if(pointerActive||ctaHover){
          var nx=gx/(Math.abs(gx)+150);
          var ny=gy/(Math.abs(gy)+150);
          lookX=nx<0?nx*4.2:nx*2.5;
          lookY=ny*3.0;
          leanX=nx*5.5;
          leanY=ny*3.8;
          leanRot=nx*4.2;
        }else{
          lookX=Math.sin(t*0.52)*1.2-0.25;
          lookY=Math.sin(t*1.04)*0.55;
        }
      }
      eyeX+=(lookX-eyeX)*0.14;
      eyeY+=(lookY-eyeY)*0.14;
      bodyX+=(leanX-bodyX)*0.10;
      bodyY+=(leanY-bodyY)*0.10;
      bodyRot+=(leanRot-bodyRot)*0.10;

      if(whaleEyes){
        whaleEyes.setAttribute('transform','translate('+eyeX.toFixed(2)+' '+eyeY.toFixed(2)+')');
      }
      if(whaleTilt){
        whaleTilt.style.transform='translate3d('+bodyX.toFixed(2)+'px,'+bodyY.toFixed(2)+'px,0) rotate('+bodyRot.toFixed(2)+'deg)';
      }
      if(whaleFloor){
        var sx=1-(bodyY*0.012);
        whaleFloor.style.transform='translate3d('+(bodyX*0.55).toFixed(2)+'px,0,0) scale('+sx.toFixed(3)+')';
      }
    }

    function drawFrame(ts){
      ctx.clearRect(0,0,w,h);
      var t=(ts||0)*0.001;
      var dark=isDark();
      var anchor=anchorPos();

      if(!pointerActive){
        if(reduceMotion){
          tx=anchor.x;ty=anchor.y;
        }else{
          tx=anchor.x+Math.sin(t*0.52)*20;
          ty=anchor.y+Math.sin(t*1.04)*9;
        }
        targetStrength=0.40;
      }

      if(reduceMotion){
        lx=tx;ly=ty;strength=0.40;
      }else{
        lx+=(tx-lx)*0.13;
        ly+=(ty-ly)*0.13;
        strength+=(targetStrength-strength)*0.11;
      }

      updateWhale(anchor,t);

      for(var wi=waves.length-1;wi>=0;wi--){
        var wv=waves[wi];
        wv.r+=wv.speed;
        if(wv.r-wv.band>wv.maxR)waves.splice(wi,1);
      }

      var glow=ctx.createRadialGradient(lx,ly,0,lx,ly,lensR*1.06);
      if(dark){
        glow.addColorStop(0,'rgba(91,123,255,'+(0.088*strength).toFixed(3)+')');
        glow.addColorStop(0.55,'rgba(77,107,254,'+(0.025*strength).toFixed(3)+')');
        glow.addColorStop(1,'rgba(77,107,254,0)');
      }else{
        glow.addColorStop(0,'rgba(77,107,254,'+(0.045*strength).toFixed(3)+')');
        glow.addColorStop(0.55,'rgba(77,107,254,'+(0.012*strength).toFixed(3)+')');
        glow.addColorStop(1,'rgba(77,107,254,0)');
      }
      ctx.fillStyle=glow;
      ctx.fillRect(0,0,w,h);

      var ox=((w%gap)*0.5);
      var oy=((h%gap)*0.5);
      var baseR=1.0;
      var focal=3.5;
      var invR=1/lensR;
      var halfPi=Math.PI*0.5;
      var twoPi=Math.PI*2;
      var clearR=whale?(w<640?80:94):0;
      var clearR2=clearR*clearR;

      var restAlpha=dark?0.105:0.08;
      var restFill=dark?'rgba(148,168,255,'+restAlpha+')':'rgba(11,13,19,'+restAlpha+')';
      var bR=dark?136:22, bG=dark?156:30, bB=dark?224:50;
      var aR=dark?104:77, aG=dark?138:107, aB=dark?255:254;
      var sR=dark?214:136, sG=dark?228:164, sB=dark?255:255;

      ctx.fillStyle=restFill;
      ctx.beginPath();

      var activeCount=0;
      var ax=[],ay=[],arx=[],ary=[],aang=[],ar=[],ag=[],ab=[],aa=[];

      for(var gy=oy;gy<=h+gap;gy+=gap){
        for(var gx=ox;gx<=w+gap;gx+=gap){
          var dx=gx-lx,dy=gy-ly;
          var d2=dx*dx+dy*dy;
          var inLens=d2<lensR*lensR;
          var wz=0,wPushX=0,wPushY=0,wGreen=0;

          if(waves.length>0){
            for(var k=0;k<waves.length;k++){
              var wg=waves[k];
              var wdx=gx-wg.x,wdy=gy-wg.y;
              var wd=Math.sqrt(wdx*wdx+wdy*wdy);
              var delta=Math.abs(wd-wg.r);
              if(delta<wg.band){
                var env=Math.cos((delta/wg.band)*halfPi);
                var fade=Math.max(0,1-wg.r/wg.maxR);
                var contrib=env*env*fade*wg.amp;
                if(contrib>0.008){
                  wz+=contrib;
                  if(wd>0.5){
                    var push=contrib*5.8;
                    wPushX+=(wdx/wd)*push;
                    wPushY+=(wdy/wd)*push;
                  }
                  if(wg.green)wGreen=Math.max(wGreen,contrib);
                }
              }
            }
          }

          var wdxA=gx-anchor.x,wdyA=gy-anchor.y;
          var whaleD2=wdxA*wdxA+wdyA*wdyA;
          var inClear=clearR2>0&&whaleD2<clearR2;

          if(!inLens&&wz<0.01&&!inClear){
            ctx.moveTo(gx+baseR,gy);
            ctx.arc(gx,gy,baseR,0,twoPi);
            continue;
          }

          var px=gx+wPushX,py=gy+wPushY;
          var zLens=0,slope=0,spec=0,ang=0;

          if(inLens){
            var dist=Math.sqrt(d2);
            var u=dist*invR;
            var dome=Math.cos(u*halfPi);
            zLens=Math.pow(dome,1.45)*strength;
            var effZ=Math.min(0.95,zLens)*0.72;
            var persp=focal/(focal-effZ);
            px=lx+dx*persp+wPushX;
            py=ly+dy*persp+wPushY;
            slope=Math.sin(u*Math.PI)*Math.min(1,strength);
            if(dist>0.5){
              var ux=dx/dist,uy=dy/dist;
              var nx=ux*slope*0.56,ny=uy*slope*0.56;
              var nz=Math.sqrt(Math.max(0.2,1-nx*nx-ny*ny));
              var light=Math.max(0,nx*-0.42+ny*-0.5+nz*0.76);
              spec=Math.pow(light,3.4)*Math.min(1,zLens);
              ang=Math.atan2(dy,dx);
            }else{
              spec=0.48*Math.min(1,zLens);
            }
          }

          var totalZ=Math.min(1.05,zLens+wz*0.72);
          var dotR=baseR*(1+zLens*0.80+wz*0.62);
          var radScale=1-Math.min(0.20,slope*0.18);

          var tint=Math.min(1,totalZ*0.92);
          var cr=bR+(aR-bR)*tint;
          var cg=bG+(aG-bG)*tint;
          var cb=bB+(aB-bB)*tint;

          if(spec>0.01){
            var sp=Math.min(1,spec*(dark?0.60:0.36));
            cr+=(sR-cr)*sp;
            cg+=(sG-cg)*sp;
            cb+=(sB-cb)*sp;
          }
          if(wGreen>0.01){
            var gm=Math.min(1,wGreen*1.35);
            cr+=(16-cr)*gm;
            cg+=(185-cg)*gm;
            cb+=(129-cb)*gm;
          }

          var alpha=restAlpha+Math.min(dark?0.40:0.32,totalZ*(dark?0.34:0.28)+spec*0.08);

          if(clearR2>0){
            var pdxA=px-anchor.x,pdyA=py-anchor.y;
            var pWhaleD2=pdxA*pdxA+pdyA*pdyA;
            if(pWhaleD2<clearR2){
              var wdNorm=Math.sqrt(pWhaleD2)/clearR;
              var fadeOut=wdNorm<0.58?0:(wdNorm-0.58)/0.42;
              alpha*=fadeOut*fadeOut;
              if(alpha<0.01)continue;
            }
          }

          ax[activeCount]=px;
          ay[activeCount]=py;
          arx[activeCount]=dotR*radScale;
          ary[activeCount]=dotR;
          aang[activeCount]=ang;
          ar[activeCount]=Math.round(cr);
          ag[activeCount]=Math.round(cg);
          ab[activeCount]=Math.round(cb);
          aa[activeCount]=alpha;
          activeCount++;
        }
      }
      ctx.fill();

      for(var idx=0;idx<activeCount;idx++){
        ctx.fillStyle='rgba('+ar[idx]+','+ag[idx]+','+ab[idx]+','+aa[idx].toFixed(3)+')';
        ctx.beginPath();
        if(hasEllipse&&Math.abs(arx[idx]-ary[idx])>0.06){
          ctx.ellipse(ax[idx],ay[idx],arx[idx],ary[idx],aang[idx],0,twoPi);
        }else{
          ctx.arc(ax[idx],ay[idx],ary[idx],0,twoPi);
        }
        ctx.fill();
      }

      if(!reduceMotion&&!document.hidden){
        rafId=requestAnimationFrame(drawFrame);
      }
    }

    function startLoop(){
      if(rafId)cancelAnimationFrame(rafId);
      if(reduceMotion){drawFrame(0);return;}
      if(!document.hidden)rafId=requestAnimationFrame(drawFrame);
    }

    triggerWave=spawnWave;
    resize();
    startLoop();
    scheduleBlink();

    window.addEventListener('resize',function(){resize();if(reduceMotion)drawFrame(0);});
    document.addEventListener('visibilitychange',function(){
      if(document.hidden&&rafId){cancelAnimationFrame(rafId);rafId=0;}
      else if(!document.hidden&&!reduceMotion&&!rafId){rafId=requestAnimationFrame(drawFrame);}
    });

    if(whale&&shell&&shell.dataset.ok==='1'&&!reduceMotion){
      setTimeout(function(){
        var a=anchorPos();
        pokeWhale(true);
        spawnWave(a.x,a.y,{amp:0.52,speed:5.8,band:60});
      },140);
    }

    var releaseTimer=0;
    function resetPointer(){
      clearTimeout(releaseTimer);
      pointerActive=false;
      pointerDown=false;
    }
    window.addEventListener('pointermove',function(e){
      clearTimeout(releaseTimer);
      tx=e.clientX;ty=e.clientY;
      pointerActive=true;
      targetStrength=pointerDown?1.0:0.86;
    },{passive:true});
    document.documentElement.addEventListener('pointerleave',resetPointer);
    window.addEventListener('blur',resetPointer);
    window.addEventListener('pointercancel',resetPointer,{passive:true});
    window.addEventListener('pointerup',function(e){
      pointerDown=false;
      if(e&&e.pointerType==='touch'){
        clearTimeout(releaseTimer);
        releaseTimer=setTimeout(function(){pointerActive=false;},1600);
      }else if(pointerActive){
        targetStrength=0.86;
      }
    },{passive:true});

    if(cta){
      cta.addEventListener('pointerenter',function(){ctaHover=true;});
      cta.addEventListener('pointerleave',function(){ctaHover=false;});
    }

    if(whale){
      var onWhaleTap=function(e){
        e.stopPropagation();
        pokeWhale(true);
        var a=anchorPos();
        tx=a.x;ty=a.y;
        spawnWave(a.x,a.y,{amp:0.58,speed:6.0,band:62});
      };
      whale.addEventListener('click',onWhaleTap);
      whale.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();onWhaleTap(e);}});
    }

    document.addEventListener('pointerdown',function(e){
      tx=e.clientX;ty=e.clientY;
      pointerActive=true;
      pointerDown=true;
      targetStrength=1.0;
      if(e.target&&e.target.closest&&e.target.closest('a,button,summary,textarea,input,#dsb-whale'))return;
      spawnWave(e.clientX,e.clientY,{amp:0.48,speed:5.6,band:54});
    },{passive:true});
  }

  if(copyBtn&&cbBox){
    copyBtn.hidden=false;
    var defaultText=copyBtn.textContent;
    var doneText=copyBtn.dataset.done||'Copied';
    var copyTimer=0;
    copyBtn.addEventListener('click',function(){
      var val=cbBox.value||'';
      var onCopied=function(){
        copyBtn.textContent=doneText;
        copyBtn.classList.add('is-copied');
        clearTimeout(copyTimer);
        copyTimer=setTimeout(function(){copyBtn.textContent=defaultText;copyBtn.classList.remove('is-copied');},2200);
        if(triggerWave){
          var r=copyBtn.getBoundingClientRect();
          triggerWave(r.left+r.width/2,r.top+r.height/2,{amp:0.65,speed:6.0,band:64,green:true});
        }
      };
      var fallbackCopy=function(){
        cbBox.focus();
        cbBox.select();
        try{if(cbBox.setSelectionRange)cbBox.setSelectionRange(0,val.length);}catch(_s){}
        try{if(document.execCommand('copy'))onCopied();}catch(_e){}
      };
      if(navigator.clipboard&&navigator.clipboard.writeText){
        var settled=false;
        var clipTimeout=setTimeout(function(){
          if(settled)return;
          settled=true;
          fallbackCopy();
        },1200);
        navigator.clipboard.writeText(val).then(function(){
          if(settled)return;
          settled=true;
          clearTimeout(clipTimeout);
          onCopied();
        },function(){
          if(settled)return;
          settled=true;
          clearTimeout(clipTimeout);
          fallbackCopy();
        });
      }else{
        fallbackCopy();
      }
    });
  }
})();`

function pageShell(title, bodyHtml, {
  lang = 'en',
  portal = false,
  topStatusHtml = '',
  dockHtml = '',
  scriptNonce = null,
  okState = false,
} = {}) {
  const safeNonce = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce) ? scriptNonce : null
  const content = portal
    ? `<div class="portal"${okState ? ' data-ok="1"' : ''}>
    <header class="portal-head">
      <div class="portal-brand">${renderMiniWhale(22)}<span>DS Bot</span></div>
      ${topStatusHtml ? `<div class="portal-status">${topStatusHtml}</div>` : ''}
    </header>
    <main class="portal-stage">${bodyHtml}</main>
    <footer class="portal-dock">${dockHtml}</footer>
  </div>`
    : `<main class="form-stage">
    <div class="portal-brand form-brand">${renderMiniWhale(24)}<span>DS Bot</span></div>
    ${bodyHtml}
  </main>`

  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — DS Bot</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8f9fc;
      --surface: rgba(255, 255, 255, 0.80);
      --surface-solid: #eef0f5;
      --surface-hover: #e5e8f0;
      --line: rgba(11, 13, 19, 0.08);
      --ink: #0b0d13;
      --ink-2: rgba(11, 13, 19, 0.56);
      --ink-3: rgba(11, 13, 19, 0.38);
      --accent: #4d6bfe;
      --whale-top: #607dff;
      --whale-bot: #405ef5;
      --muted-whale-top: #98a4bc;
      --muted-whale-bot: #7d89a3;
      --floor-shadow: rgba(29, 45, 118, 0.16);
      --glow-1: rgba(77, 107, 254, 0.085);
      --glow-2: rgba(77, 107, 254, 0.025);
      --btn-bg: #0b0d13;
      --btn-ink: #ffffff;
      --btn-hover: #212533;
      --btn-shadow: 0 12px 28px -12px rgba(11, 13, 19, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.14);
      --tray-shadow: 0 12px 32px -18px rgba(11, 13, 19, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.72);
      --green: #10b981;
      --danger: #e5484d;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #090b10;
        --surface: rgba(18, 22, 34, 0.78);
        --surface-solid: #141824;
        --surface-hover: #1c2233;
        --line: rgba(243, 244, 247, 0.09);
        --ink: #f3f4f7;
        --ink-2: rgba(243, 244, 247, 0.60);
        --ink-3: rgba(243, 244, 247, 0.38);
        --accent: #5b7bff;
        --whale-top: #728eff;
        --whale-bot: #4c6afe;
        --muted-whale-top: #6c7791;
        --muted-whale-bot: #505a72;
        --floor-shadow: rgba(0, 0, 0, 0.56);
        --glow-1: rgba(77, 107, 254, 0.15);
        --glow-2: rgba(77, 107, 254, 0.04);
        --btn-bg: #f3f4f7;
        --btn-ink: #090b10;
        --btn-hover: #e1e5ee;
        --btn-shadow: 0 14px 30px -12px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.8);
        --tray-shadow: 0 16px 36px -18px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.06);
        --green: #34d399;
        --danger: #ff646c;
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", system-ui, sans-serif;
      background-color: var(--bg);
      background-image:
        radial-gradient(640px 440px at 50% 24%, var(--glow-1), var(--glow-2) 52%, transparent 76%);
      background-attachment: fixed;
      color: var(--ink);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }
    .fx-canvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 0;
    }

    /* Three-zone full-viewport portal layout */
    .portal {
      position: relative;
      z-index: 1;
      min-height: 100vh;
      min-height: 100dvh;
      display: grid;
      grid-template-rows: auto 1fr auto;
      padding: env(safe-area-inset-top, 0px) 0 env(safe-area-inset-bottom, 0px);
    }
    .portal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      width: 100%;
      max-width: 720px;
      margin: 0 auto;
      padding: 20px 24px 0;
    }
    .portal-brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--ink);
      user-select: none;
      -webkit-user-select: none;
    }
    .brand-whale { display: block; flex: 0 0 auto; }
    .portal-status {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 13.5px;
      font-weight: 500;
      color: var(--ink-2);
      white-space: nowrap;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex: 0 0 auto;
    }
    .status-dot-ok { background: var(--green); }
    .status-dot-err { background: var(--danger); }

    .portal-stage {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 28px 24px 36px;
      width: 100%;
      max-width: 440px;
      margin: 0 auto;
    }

    /* Sculptural Whale Hero + Grounded Shadow */
    .whale-hero {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      margin: 0 0 28px;
    }
    .whale-interactive {
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
      outline: none;
    }
    .whale-float {
      animation: dsb-float 5.2s ease-in-out infinite;
      transform-origin: 50% 85%;
    }
    .whale-tilt {
      display: inline-flex;
      will-change: transform;
    }
    .whale-svg {
      display: block;
      width: clamp(124px, 30vw, 152px);
      height: clamp(124px, 30vw, 152px);
      transition: transform 220ms cubic-bezier(0.22, 1.4, 0.36, 1);
    }
    .whale-interactive:hover .whale-svg {
      transform: scale(1.045);
    }
    .whale-floor {
      width: clamp(68px, 16vw, 84px);
      height: 14px;
      margin-top: -16px;
      border-radius: 50%;
      background: radial-gradient(closest-side, var(--floor-shadow), transparent 76%);
      animation: dsb-shadow 5.2s ease-in-out infinite;
      will-change: transform, opacity;
    }
    .whale-eye-happy { opacity: 0; }
    .whale-interactive.is-happy .whale-eye-open { opacity: 0; }
    .whale-interactive.is-happy .whale-eye-happy { opacity: 1; }
    .whale-interactive.is-poked .whale-float {
      animation: dsb-poke 580ms cubic-bezier(0.22, 1, 0.36, 1), dsb-float 5.2s ease-in-out 580ms infinite;
    }
    .whale-interactive.is-blinking .whale-eye rect {
      animation: dsb-blink 240ms ease-in-out;
      transform-box: fill-box;
      transform-origin: center;
    }
    @keyframes dsb-float {
      0%, 100% { transform: translate3d(0, 0, 0); }
      50% { transform: translate3d(0, -6px, 0); }
    }
    @keyframes dsb-shadow {
      0%, 100% { opacity: 0.92; scale: 1; }
      50% { opacity: 0.62; scale: 0.88; }
    }
    @keyframes dsb-poke {
      0% { transform: scale(1, 1) translate3d(0, 0, 0); }
      20% { transform: scale(1.11, 0.88) translate3d(0, 5px, 0); }
      50% { transform: scale(0.94, 1.09) translate3d(0, -14px, 0) rotate(-3.5deg); }
      78% { transform: scale(1.03, 0.98) translate3d(0, 2px, 0) rotate(1.2deg); }
      100% { transform: scale(1, 1) translate3d(0, 0, 0); }
    }
    @keyframes dsb-blink {
      0%, 100% { transform: scaleY(1); }
      45% { transform: scaleY(0.12); }
    }
    @media (prefers-reduced-motion: reduce) {
      .whale-float, .whale-floor { animation: none; }
    }

    /* Typography */
    .portal-stage h1 {
      margin: 0 0 10px;
      font-size: clamp(32px, 7.5vw, 44px);
      font-weight: 650;
      letter-spacing: -0.038em;
      line-height: 1.12;
      color: var(--ink);
    }
    .portal-sub {
      margin: 0 0 32px;
      font-size: 15px;
      color: var(--ink-2);
      line-height: 1.55;
      max-width: 30ch;
    }

    /* Primary & Secondary Actions */
    .cta-primary, .cta-secondary {
      position: relative;
      overflow: hidden;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 232px;
      max-width: 100%;
      height: 52px;
      padding: 0 32px;
      border-radius: 999px;
      border: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 150ms ease, transform 150ms cubic-bezier(0.22, 1.4, 0.36, 1), box-shadow 180ms ease;
    }
    .cta-primary {
      background: var(--btn-bg);
      color: var(--btn-ink);
      box-shadow: var(--btn-shadow);
    }
    .cta-primary::after {
      content: '';
      position: absolute;
      inset: 0;
      background: linear-gradient(110deg, transparent 28%, rgba(255, 255, 255, 0.16) 50%, transparent 72%);
      transform: translateX(-125%);
      transition: transform 520ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
    }
    .cta-primary:hover {
      background: var(--btn-hover);
      transform: translateY(-1px);
    }
    .cta-primary:hover::after { transform: translateX(125%); }
    .cta-primary:active, .cta-secondary:active { transform: scale(0.965); }
    .cta-secondary {
      background: var(--surface-solid);
      color: var(--ink);
    }
    .cta-secondary:hover { background: var(--surface-hover); }
    .cta-primary:focus-visible, .cta-secondary:focus-visible, .copy-pill:focus-visible, .fallback summary:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 3px;
    }

    .err-code {
      display: inline-block;
      margin-top: 22px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      color: var(--ink-3);
    }

    /* Bottom Utility Dock for HarmonyOS / Manual Copy */
    .portal-dock {
      width: 100%;
      max-width: 440px;
      margin: 0 auto;
      padding: 0 20px 26px;
    }
    .portal-dock:empty { display: none; }
    .fallback {
      width: 100%;
      text-align: center;
    }
    .fallback summary {
      list-style: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 13.5px;
      font-weight: 500;
      color: var(--ink-2);
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      padding: 8px 14px;
      border-radius: 999px;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .fallback summary::-webkit-details-marker { display: none; }
    .fallback summary:hover { color: var(--ink); background: var(--surface-solid); }
    .fallback-chevron {
      width: 14px;
      height: 14px;
      flex: 0 0 auto;
      color: var(--ink-3);
      transition: transform 180ms ease;
    }
    .fallback[open] .fallback-chevron { transform: rotate(180deg); }
    .fallback-tray {
      margin-top: 12px;
      padding: 16px;
      border-radius: 20px;
      background: var(--surface);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      box-shadow: var(--tray-shadow);
      text-align: left;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .fallback-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .callback-hint {
      margin: 0;
      font-size: 13.5px;
      color: var(--ink-2);
      line-height: 1.4;
    }
    .copy-pill {
      flex: 0 0 auto;
      border: 0;
      border-radius: 999px;
      padding: 7px 14px;
      background: var(--btn-bg);
      color: var(--btn-ink);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, transform 120ms ease;
    }
    .copy-pill:hover { background: var(--btn-hover); }
    .copy-pill:active { transform: scale(0.95); }
    .copy-pill.is-copied { background: var(--green); color: #ffffff; }
    .callback-box {
      width: 100%;
      resize: none;
      padding: 10px 12px;
      border-radius: 12px;
      border: 0;
      background: var(--bg);
      color: var(--ink-2);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 16px;
      letter-spacing: -0.02em;
      line-height: 1.4;
      word-break: break-all;
      scrollbar-width: none;
      user-select: all;
      -webkit-user-select: all;
      outline: none;
    }
    .callback-box::-webkit-scrollbar { display: none; }
    .callback-box:focus { box-shadow: 0 0 0 2px var(--accent); color: var(--ink); }
    .callback-meta {
      margin: 0;
      font-size: 13px;
      color: var(--ink-3);
      line-height: 1.45;
    }

    /* Consent & Provider Chooser Pages (Zero-JS) */
    .form-stage {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 380px;
      margin: 0 auto;
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: 40px 24px 52px;
    }
    .form-brand { margin: 0 0 26px; }
    .form-stage h1 {
      margin: 0 0 8px;
      font-size: 26px;
      font-weight: 650;
      letter-spacing: -0.03em;
      line-height: 1.22;
    }
    .sub {
      margin: 0 0 28px;
      font-size: 15px;
      color: var(--ink-2);
      line-height: 1.55;
    }
    .sub strong { color: var(--ink); font-weight: 500; }
    .user-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px 14px;
      border-radius: 16px;
      background: var(--surface-solid);
      margin-bottom: 20px;
    }
    .avatar {
      width: 38px;
      height: 38px;
      border-radius: 999px;
      object-fit: cover;
      background: var(--line);
      flex: 0 0 auto;
    }
    .user-meta { min-width: 0; flex: 1; }
    .user-name { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .user-email { font-size: 13px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .scopes {
      margin: 0 0 24px;
      padding: 0 0 0 18px;
      font-size: 14px;
      color: var(--ink-2);
    }
    .scopes li { margin-bottom: 6px; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row { display: flex; gap: 10px; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 48px;
      padding: 12px 24px;
      border-radius: 999px;
      border: 0;
      font-size: 15px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 140ms ease, transform 140ms ease;
    }
    .btn:active { transform: scale(0.97); }
    .btn-primary { background: var(--btn-bg); color: var(--btn-ink); }
    .btn-primary:hover { background: var(--btn-hover); }
    .btn-secondary { background: var(--surface-solid); color: var(--ink); }
    .btn-secondary:hover { background: var(--surface-hover); }
    .link-btn {
      background: none;
      border: 0;
      color: var(--ink-2);
      font-size: 13.5px;
      padding: 8px 0 0;
      cursor: pointer;
      text-decoration: none;
    }
    .link-btn:hover { color: var(--ink); text-decoration: underline; }
    .footer-note {
      margin: 20px 0 0;
      font-size: 13px;
      color: var(--ink-3);
      line-height: 1.5;
    }
  </style>
</head>
<body>
  ${safeNonce ? '<canvas id="dsb-fx" class="fx-canvas" aria-hidden="true"></canvas>' : ''}
  ${content}
  ${safeNonce ? `<script nonce="${safeNonce}">${HANDOFF_INTERACTIVE_SCRIPT}</script>` : ''}
</body>
</html>`
}

function renderScopeList(scopes) {
  const items = scopes.map((scope) => {
    const label = SCOPE_DESCRIPTIONS[scope] ?? scope
    return `<li>${escapeHtml(label)}</li>`
  }).join('')
  return `<ul class="scopes">${items}</ul>`
}

export function renderProviderChooserPage({ client, redirectHost, scopes, providers, txId, csrfToken }) {
  const providerButtons = providers.length > 0
    ? providers.map((provider) => (
      `<a class="btn btn-primary" href="/oauth2/login/${encodeURIComponent(provider.id)}?tx=${encodeURIComponent(txId)}">Continue with ${escapeHtml(provider.label)}</a>`
    )).join('')
    : '<p class="sub">No sign-in providers are currently configured.</p>'

  const body = `
    <h1>Sign in to DS Bot</h1>
    <p class="sub">To continue to <strong>${escapeHtml(client.name)}</strong> (${escapeHtml(redirectHost)}), sign in with your DS Bot account.</p>
    ${renderScopeList(scopes)}
    <div class="stack">
      ${providerButtons}
      <form method="POST" action="/oauth2/authorize">
        <input type="hidden" name="tx" value="${escapeHtml(txId)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Cancel</button>
      </form>
    </div>
    <p class="footer-note">You will return to ${escapeHtml(redirectHost)} after authorizing.</p>
  `
  return pageShell('Sign in', body)
}

export function renderConsentPage({ client, redirectHost, scopes, user, txId, csrfToken }) {
  const displayName = user.displayName || 'DS Bot User'
  const secondary = user.email || (user.providers?.length ? `Signed in with ${user.providers.join(', ')}` : user.id)
  const avatarHtml = user.avatarUrl
    ? `<img class="avatar" src="${escapeHtml(user.avatarUrl)}" alt="">`
    : '<div class="avatar" aria-hidden="true"></div>'

  const body = `
    <h1>Authorize ${escapeHtml(client.name)}</h1>
    <p class="sub"><strong>${escapeHtml(client.name)}</strong> (${escapeHtml(redirectHost)}) wants to access your DS Bot account.</p>
    <div class="user-box">
      ${avatarHtml}
      <div class="user-meta">
        <div class="user-name">${escapeHtml(displayName)}</div>
        <div class="user-email">${escapeHtml(secondary)}</div>
      </div>
    </div>
    ${renderScopeList(scopes)}
    <form method="POST" action="/oauth2/authorize" class="stack">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="row">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
      </div>
      <button class="link-btn" type="submit" name="decision" value="switch_account">Use a different account</button>
    </form>
    <p class="footer-note">Redirect target: ${escapeHtml(redirectHost)}</p>
  `
  return pageShell(`Authorize ${client.name}`, body)
}

export function renderErrorPage({ title = 'Authorization error', message, code, lang = 'en' }) {
  const zh = lang === 'zh'
  const topStatusHtml = `<span class="status-dot status-dot-err" aria-hidden="true"></span><span>${escapeHtml(zh ? '链接已失效' : 'Link expired')}</span>`
  const body = `
    ${renderHeroWhale({ muted: true, interactive: false })}
    <h1>${escapeHtml(title)}</h1>
    <p class="portal-sub">${escapeHtml(message)}</p>
    ${code ? `<span class="err-code">${escapeHtml(code)}</span>` : ''}
  `
  return pageShell(title, body, { lang, portal: true, topStatusHtml })
}

const ALLOWED_HANDOFF_SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/
const BLOCKED_HANDOFF_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'http:'])

function isSafeHandoffUrl(raw, allowedPrefix = 'dsbot://') {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  try {
    const parsed = new URL(raw)
    const proto = parsed.protocol.toLowerCase()
    if (!ALLOWED_HANDOFF_SCHEME_RE.test(proto) || BLOCKED_HANDOFF_SCHEMES.has(proto)) return false
    if (proto === 'dsbot:') return true
    if (typeof allowedPrefix === 'string' && allowedPrefix !== '') {
      const prefixParsed = new URL(allowedPrefix)
      const prefixProto = prefixParsed.protocol.toLowerCase()
      return !BLOCKED_HANDOFF_SCHEMES.has(prefixProto)
        && proto === prefixProto
        && parsed.host.toLowerCase() === prefixParsed.host.toLowerCase()
        && parsed.pathname === prefixParsed.pathname
    }
    return false
  } catch {
    return false
  }
}

export function renderMobileHandoffPage({ ok, targetUrl, allowedRedirectUri = '', providerLabel = '', errorCode = '', lang = 'en', scriptNonce = null }) {
  const zh = lang === 'zh'
  const safeTarget = isSafeHandoffUrl(targetUrl, allowedRedirectUri || 'dsbot://') ? escapeHtml(targetUrl) : ''
  const interactive = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce)
  const localizedProvider = zh && providerLabel === 'Zhihu' ? '知乎' : providerLabel

  if (ok && safeTarget) {
    const title = zh ? '登录已完成' : 'Sign-in complete'
    const sub = zh ? '回到 DS Bot 继续使用' : 'Return to DS Bot to continue.'
    const statusText = zh
      ? (localizedProvider ? `${localizedProvider} 已验证` : '身份已验证')
      : (localizedProvider ? `Verified with ${localizedProvider}` : 'Verified')
    const topStatusHtml = `<span class="status-dot status-dot-ok" aria-hidden="true"></span><span>${escapeHtml(statusText)}</span>`
    const openLabel = zh ? '打开 DS Bot' : 'Open DS Bot'
    const fallbackTitle = zh ? '无法跳转？鸿蒙 / 卓易通手动完成' : "Didn't open? Copy callback link"
    const fallbackHint = zh ? '复制后切回 DS Bot 粘贴即可' : 'Copy and paste back into DS Bot.'
    const copyLabel = zh ? '复制链接' : 'Copy link'
    const copiedLabel = zh ? '已复制 ✓' : 'Copied ✓'
    const copyAria = zh ? 'DS Bot 登录回调链接' : 'DS Bot sign-in callback link'
    const footer = zh
      ? '一次性链接，2 分钟内有效，仅限本机使用。'
      : 'One-time link, valid for 2 minutes on this device.'
    const chevron = '<svg class="fallback-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>'

    const body = `
      ${renderHeroWhale({ muted: false, interactive })}
      <h1>${escapeHtml(title)}</h1>
      <p class="portal-sub">${escapeHtml(sub)}</p>
      <a class="cta-primary" href="${safeTarget}" target="_blank" rel="noopener noreferrer">${escapeHtml(openLabel)}</a>
    `
    const dockHtml = `
      <details class="fallback">
        <summary><span>${escapeHtml(fallbackTitle)}</span>${chevron}</summary>
        <div class="fallback-tray">
          <div class="fallback-head">
            <p class="callback-hint">${escapeHtml(fallbackHint)}</p>
            <button id="dsb-copy-btn" class="copy-pill" type="button" hidden data-done="${escapeHtml(copiedLabel)}">${escapeHtml(copyLabel)}</button>
          </div>
          <textarea id="dsb-callback-box" class="callback-box" readonly rows="4" aria-label="${escapeHtml(copyAria)}">${safeTarget}</textarea>
          <p class="callback-meta">${escapeHtml(footer)}</p>
        </div>
      </details>
    `
    return pageShell(title, body, { lang, portal: true, topStatusHtml, dockHtml, scriptNonce, okState: true })
  }

  const title = errorCode === 'access_denied'
    ? (zh ? '已取消登录' : 'Sign-in cancelled')
    : errorCode === 'expired_state'
      ? (zh ? '登录已过期' : 'Sign-in expired')
      : (zh ? '登录失败' : 'Sign-in failed')
  const statusText = errorCode === 'access_denied'
    ? (zh ? '已取消授权' : 'Cancelled')
    : (zh ? '验证未完成' : 'Incomplete')
  const topStatusHtml = `<span class="status-dot status-dot-err" aria-hidden="true"></span><span>${escapeHtml(statusText)}</span>`
  const message = errorCode === 'access_denied'
    ? (zh ? '本次授权已取消，可返回 DS Bot 重试。' : 'Authorization was cancelled. Return to DS Bot to try again.')
    : errorCode === 'expired_state'
      ? (zh ? '本次登录已过期，请返回 DS Bot 重新发起。' : 'This sign-in session expired. Return to DS Bot and try again.')
      : (zh ? '未能完成登录，请返回 DS Bot 重试。' : 'Could not complete sign-in. Return to DS Bot and try again.')
  const returnLabel = zh ? '返回 DS Bot' : 'Return to DS Bot'
  const body = `
    ${renderHeroWhale({ muted: true, interactive })}
    <h1>${escapeHtml(title)}</h1>
    <p class="portal-sub">${escapeHtml(message)}</p>
    ${safeTarget ? `<a class="cta-secondary" href="${safeTarget}" target="_blank" rel="noopener noreferrer">${escapeHtml(returnLabel)}</a>` : ''}
    ${errorCode ? `<span class="err-code">${escapeHtml(errorCode)}</span>` : ''}
  `
  return pageShell(title, body, { lang, portal: true, topStatusHtml, scriptNonce })
}
