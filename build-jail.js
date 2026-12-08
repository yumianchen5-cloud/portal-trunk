#!/usr/bin/env node
'use strict';
const fs=require('fs'),path=require('path'),{spawnSync}=require('child_process');
const root=fs.existsSync(path.join(__dirname,'core'))?path.join(__dirname,'core'):path.resolve(__dirname,'../..');
if(process.platform!=='linux')throw new Error('PortalTrunk Run requires Linux with Landlock. Identity and Work can be embedded separately.');
const out=path.join(root,'runtime','run-jail');
const result=spawnSync(process.env.CC||'cc',['-O2','-Wall','-Wextra','-o',out,path.join(root,'runtime','run-jail.c')],{stdio:'inherit'});
if(result.error)throw result.error;
if(result.status!==0)process.exit(result.status||1);
fs.chmodSync(out,0o755);
const probe=spawnSync(out,['/','--','true'],{encoding:'utf8'});
if(probe.status!==0)throw new Error('Landlock is unavailable: '+probe.stderr);
console.log('PortalTrunk Run isolation is ready');
