const C="emevine-v7",CDN="https://cdnjs.cloudflare.com/ajax/libs/",J="https://cdn.jsdelivr.net/npm/";
const F=["/","/index.html","/app.js","/engine.js","/manifest.webmanifest","/icon.png",CDN+"react/18.3.1/umd/react.production.min.js",CDN+"react-dom/18.3.1/umd/react-dom.production.min.js",J+"htm@3.1.1/dist/htm.js",J+"lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js"];
self.addEventListener("install",e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(F)))});
self.addEventListener("activate",e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!=C).map(x=>caches.delete(x)))).then(()=>clients.claim())));
self.addEventListener("fetch",e=>{if(e.request.method!="GET")return;e.respondWith(fetch(e.request).then(r=>{if(r.ok){const x=r.clone();caches.open(C).then(c=>c.put(e.request,x))}return r}).catch(()=>caches.match(e.request)))});
