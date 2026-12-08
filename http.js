'use strict';
const http=require('http'),fs=require('fs'),path=require('path');
function serve(app,{port=4317,host='127.0.0.1'}={}){
  if(host!=='127.0.0.1'&&host!=='::1')throw new Error('Web workshop binds to loopback; use a local authenticated tunnel for remote access');
  const server=http.createServer(async(req,res)=>{
    const json=(status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
    try{
      const base='http://'+req.headers.host;
      const requestHost=new URL(base);
      if(!['127.0.0.1','localhost','[::1]'].includes(requestHost.hostname)||Number(requestHost.port||80)!==server.address().port)return json(403,{error:'HOST_DENIED'});
      if(req.headers.origin&&req.headers.origin!==base)return json(403,{error:'ORIGIN_DENIED'});
      if(req.method==='GET'&&req.url==='/'){
        res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",'x-content-type-options':'nosniff'});
        return fs.createReadStream(path.join(__dirname,'web','index.html')).pipe(res);
      }
      const assets={'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
      if(req.method==='GET'&&assets[req.url]){const [name,type]=assets[req.url];res.writeHead(200,{'content-type':type,'x-content-type-options':'nosniff'});return fs.createReadStream(path.join(__dirname,'web',name)).pipe(res);}
      if(req.method!=='POST'||req.url!=='/api/call')return json(404,{error:'NOT_FOUND'});
      const token=String(req.headers.authorization||'').replace(/^Bearer /,'');
      app.authenticate(token);
      let body='',size=0;
      for await(const chunk of req){size+=chunk.length;if(size>1024*1024)return json(413,{error:'BODY_TOO_LARGE'});body+=chunk;}
      const {action,input}=JSON.parse(body||'{}');
      json(200,{result:await app.call(token,action,input)});
    }catch(error){const unauthorized=error.code==='UNAUTHORIZED';json(unauthorized?401:400,{error:error.code||'INVALID',message:error.message});}
  });
  return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>resolve(server));});
}
module.exports={serve};
