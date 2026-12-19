(()=>{
/**
 * Message Spammer 2.3.0 by sy — Endcord only.
 * fade general.py spam shape. 0ms = concurrent fire (in-flight pool), not sequential await.
 * Slash /spam registers once — no dupes. delayMs only (gapMs alias fixed).
 */
var storage=vendetta.plugin.storage,logger=vendetta.logger,metro=vendetta.metro,ui=vendetta.ui||{};
function log(){try{var a=["[MsgSpam]"];for(var i=0;i<arguments.length;i++)a.push(arguments[i]);if(logger&&logger.log)logger.log.apply(logger,a);}catch(_e){}}
function toast(m){try{if(ui.toasts&&ui.toasts.showToast)ui.toasts.showToast(String(m));}catch(_e){}log("toast:",m);}
function fbp(){try{if(metro.findByProps)return metro.findByProps.apply(metro,arguments);}catch(_e){}return null;}
function fbs(n){try{if(metro.findByStoreName)return metro.findByStoreName(n);}catch(_e){}return null;}

var M={React:null,RN:null,Forms:null,Auth:null,Rest:null,MessageActions:null,SelectedChannelStore:null,ChannelStore:null};
var running=false,sent=0,targetN=0,lastError="",lastStatus="idle",activeChannel="",runId=0,abortFlags={};
var unpatches=[],slashRegistered=false;
var DEFAULT_CONCURRENCY=12;

function ensure(){
  try{
    if(typeof storage.channelId!=="string")storage.channelId="";
    if(typeof storage.message!=="string")storage.message="";
    if(typeof storage.count!=="number"||!(storage.count>0)||storage.count!==Math.floor(storage.count))storage.count=5;
    if(typeof storage.delayMs!=="number"||!(storage.delayMs>=0)||isNaN(storage.delayMs))storage.delayMs=0;
    if(typeof storage.concurrency!=="number"||!(storage.concurrency>=1))storage.concurrency=DEFAULT_CONCURRENCY;
  }catch(_e){}
}
function resolveMods(){
  try{M.React=(metro.common&&metro.common.React)||fbp("useState","createElement");}catch(_e){}
  try{M.RN=(ui.components&&ui.components.General)||(metro.common&&metro.common.ReactNative)||fbp("View","Text","ScrollView");}catch(_e2){}
  try{M.Forms=(ui.components&&ui.components.Forms)||fbp("FormSection","FormRow","FormInput")||fbp("FormRow");}catch(_e3){}
  try{M.Auth=fbp("getToken")||fbs("AuthenticationStore")||fbp("getToken","getId");}catch(_e4){}
  try{M.Rest=fbp("get")||fbp("post","get")||fbp("put","post","get");}catch(_e5){}
  try{M.MessageActions=fbp("sendMessage","receiveMessage")||fbp("sendMessage");}catch(_e6){}
  try{M.SelectedChannelStore=fbs("SelectedChannelStore")||fbp("getChannelId","getLastSelectedChannelId");}catch(_e7){}
  try{M.ChannelStore=fbs("ChannelStore")||fbp("getChannel");}catch(_e8){}
}
function getToken(){
  try{if(M.Auth&&typeof M.Auth.getToken==="function"){var t=M.Auth.getToken();if(t)return String(t).replace(/^Bot\s+/i,"").trim();}}catch(_e){}
  try{var a=fbp("getToken");if(a&&a.getToken){var t2=a.getToken();if(t2)return String(t2).replace(/^Bot\s+/i,"").trim();}}catch(_e2){}
  return "";
}
function currentChannelId(){
  try{if(M.SelectedChannelStore&&M.SelectedChannelStore.getChannelId){var id=M.SelectedChannelStore.getChannelId();if(id)return String(id);}}catch(_e){}
  try{if(M.SelectedChannelStore&&M.SelectedChannelStore.getLastSelectedChannelId){var id2=M.SelectedChannelStore.getLastSelectedChannelId();if(id2)return String(id2);}}catch(_e2){}
  return "";
}
function sleep(ms){return new Promise(function(r){setTimeout(r,Math.max(0,ms|0));});}
function nonce(){return String(Date.now()+Math.floor(Math.random()*1e6));}

function postFetch(channelId,text,token){
  var url="https://discord.com/api/v9/channels/"+channelId+"/messages";
  var headers={
    "Content-Type":"application/json",
    "Authorization":token,
    "User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9266 Chrome/156.0.8078.80 Electron/42.11.11 Safari/537.36"
  };
  var body=JSON.stringify({content:text,nonce:nonce(),tts:false,flags:0});
  if(typeof fetch==="function"){
    return fetch(url,{method:"POST",headers:headers,body:body}).then(function(r){
      return r.text().then(function(t){
        var data=null;try{data=t?JSON.parse(t):null;}catch(_e){}
        return {status:r.status,data:data,via:"fetch"};
      });
    }).catch(function(e){return {status:0,data:null,via:"fetch",error:String(e)};});
  }
  return Promise.resolve({status:0,via:"none",error:"no fetch"});
}
function postRest(channelId,text){
  try{
    if(M.Rest&&typeof M.Rest.post==="function"){
      var p=M.Rest.post({url:"/channels/"+channelId+"/messages",body:{content:text,nonce:nonce(),tts:false,flags:0}});
      if(p&&typeof p.then==="function"){
        return p.then(function(){return {status:200,via:"rest"};}).catch(function(e){
          var st=(e&&e.status)||(e&&e.body&&e.body.status)||0;
          return {status:st,data:e&&e.body,via:"rest",error:String(e)};
        });
      }
    }
  }catch(e){return Promise.resolve({status:0,via:"rest",error:String(e)});}
  return Promise.resolve({status:0,via:"rest",error:"no rest"});
}
function sendOnce(channelId,text,token){
  if(token){
    return postFetch(channelId,text,token).then(function(r){
      if(r.status===200||r.status===201)return r;
      return postRest(channelId,text).then(function(r2){
        if(r2.status===200||r2.status===201)return r2;
        return r.status?r:r2;
      });
    });
  }
  return postRest(channelId,text);
}

function spamStop(reason){
  var cid=activeChannel||String(storage.channelId||"").trim();
  if(cid)abortFlags[cid]=true;
  running=false;
  runId++;
  lastStatus="stopped";
  toast("spamstop · "+sent+"/"+(targetN||"?")+(reason?" · "+reason:""));
}

function spamStart(){
  ensure();resolveMods();
  if(running){toast("already running — spamstop first");return;}

  var channelId=String(storage.channelId||"").trim();
  if(!channelId){
    channelId=currentChannelId();
    if(channelId){try{storage.channelId=channelId;}catch(_e){}}
  }
  var text=String(storage.message||"");
  var n=Number(storage.count);
  var gapMs=Number(storage.delayMs);
  if(!(gapMs>=0)||isNaN(gapMs))gapMs=0;
  var conc=Math.max(1,Math.min(32,Math.floor(Number(storage.concurrency)||DEFAULT_CONCURRENCY)));

  if(!channelId||!/^\d{5,32}$/.test(channelId)){toast("set channel id");return;}
  if(!text){toast("set message text");return;}
  if(text.length>2000){toast("text max 2000");return;}
  if(!(n>0)||n!==Math.floor(n)||isNaN(n)){toast("set count");return;}
  if(n>1e9){toast("count too large");return;}

  var token=getToken();
  if(!token&&!(M.Rest&&M.Rest.post)){toast("no token");return;}

  abortFlags[channelId]=false;
  activeChannel=channelId;
  running=true;
  sent=0;
  targetN=n;
  lastError="";
  lastStatus="running";
  var myRun=++runId;

  var mode=gapMs>0?("gap "+gapMs+"ms"):("burst×"+conc);
  toast("spam "+n+"× · "+mode+" → "+channelId);
  log("start n="+n+" gap="+gapMs+" conc="+conc);

  (async function run(){
    try{
      if(gapMs>0){
        /* sequential with delay */
        for(var i=0;i<n;i++){
          if(myRun!==runId||abortFlags[channelId]||!running)break;
          var ok=false;
          for(var attempt=0;attempt<6;attempt++){
            if(myRun!==runId||!running)break;
            try{
              var res=await sendOnce(channelId,text,token);
              var st=res&&res.status;
              if(st===200||st===201){sent++;ok=true;if(sent%50===0||sent===n)toast("spam "+sent+"/"+n);break;}
              if(st===429){
                var ra=1.2;
                try{if(res.data&&res.data.retry_after!=null)ra=parseFloat(res.data.retry_after)||1.2;}catch(_e){}
                await sleep(Math.ceil(ra*1000)+50);
                continue;
              }
              if(st===401||st===403){lastError="auth "+st;stop=true;break;}
              await sleep(80+attempt*40);
            }catch(e){lastError=String(e);await sleep(100);}
          }
          if(!ok&&lastError)log("fail",lastError);
          if(gapMs>0)await sleep(gapMs);
        }
      }else{
        /* MAX SPEED: concurrent in-flight pool — no artificial wait between fires */
        var next=0;
        var inflight=0;
        var done=0;
        var stop=false;
        await new Promise(function(resolveAll){
          function pump(){
            if(myRun!==runId||abortFlags[channelId]||!running||stop){
              if(inflight===0)resolveAll();
              return;
            }
            while(inflight<conc&&next<n&&!stop){
              inflight++;
              next++;
              (function(){
                sendOnce(channelId,text,token).then(function(res){
                  inflight--;
                  done++;
                  var st=res&&res.status;
                  if(st===200||st===201){
                    sent++;
                    if(sent%50===0||sent===n)toast("spam "+sent+"/"+n);
                  }else if(st===429){
                    /* brief global pause then continue */
                    var ra=0.8;
                    try{if(res.data&&res.data.retry_after!=null)ra=parseFloat(res.data.retry_after)||0.8;}catch(_e){}
                    setTimeout(pump,Math.ceil(ra*1000));
                    return;
                  }else if(st===401||st===403){
                    lastError="auth "+st;stop=true;
                  }
                  if(done>=n||next>=n&&inflight===0){resolveAll();return;}
                  pump();
                }).catch(function(e){
                  inflight--;
                  done++;
                  lastError=String(e);
                  if(done>=n||next>=n&&inflight===0){resolveAll();return;}
                  pump();
                });
              })();
            }
            if(next>=n&&inflight===0)resolveAll();
          }
          pump();
        });
      }
    }catch(e){lastError=String(e);log("run",String(e));}
    if(myRun===runId){
      running=false;
      lastStatus="done "+sent+"/"+n+(lastError?" · "+lastError:"");
      toast("spam done "+sent+"/"+n);
      log("done",lastStatus);
    }
  })();
}

function registerSlash(){
  if(slashRegistered){log("slash already registered");return true;}
  try{
    var reg=null;
    if(vendetta.commands&&typeof vendetta.commands.registerCommand==="function")
      reg=vendetta.commands.registerCommand.bind(vendetta.commands);
    else{
      var Commands=fbp("registerCommand","unregisterCommand")||fbp("registerCommand");
      if(Commands&&typeof Commands.registerCommand==="function")
        reg=Commands.registerCommand.bind(Commands);
    }
    if(!reg){log("no CommandsAPI");return false;}

    /* unregister any stale /spam first if API allows */
    try{
      if(vendetta.commands&&typeof vendetta.commands.unregisterCommand==="function")
        vendetta.commands.unregisterCommand("spam");
    }catch(_e){}

    var un=reg({
      name:"spam",
      description:"Spam messages (Message Spammer)",
      options:[
        {name:"message",displayName:"message",description:"Text",required:false,type:3},
        {name:"count",displayName:"count",description:"How many",required:false,type:4},
        {name:"delay",displayName:"delay",description:"Gap ms (0 = max speed burst)",required:false,type:4},
        {name:"channel",displayName:"channel",description:"Channel id",required:false,type:3}
      ],
      execute:function(args,ctx){
        try{
          var get=function(n){
            if(!args)return null;
            if(Array.isArray(args)){
              for(var i=0;i<args.length;i++)if(args[i]&&args[i].name===n)return args[i].value;
              return null;
            }
            if(typeof args.get==="function")return args.get(n);
            if(args[n]!=null)return args[n];
            return null;
          };
          var msg=get("message");if(msg!=null)storage.message=String(msg);
          var c=get("count");if(c!=null){var cn=Number(c);if(cn>0)storage.count=cn;}
          var d=get("delay");if(d!=null){var dn=Number(d);if(dn>=0)storage.delayMs=dn;}
          var ch=get("channel");
          if(ch)storage.channelId=String(ch);
          else if(ctx&&ctx.channel&&ctx.channel.id)storage.channelId=String(ctx.channel.id);
          else if(ctx&&ctx.channelId)storage.channelId=String(ctx.channelId);
          else{
            var cur=currentChannelId();
            if(cur)storage.channelId=cur;
          }
          spamStart();
          return {type:4,data:{content:"spam started → "+(storage.channelId||"?")}};
        }catch(e){return {type:4,data:{content:"spam error: "+String(e)}};}
      }
    });
    if(typeof un==="function")unpatches.push(un);
    slashRegistered=true;
    log("slash /spam registered once");
    return true;
  }catch(e){log("registerSlash",String(e));return false;}
}

function onLoad(){
  try{
    ensure();resolveMods();
    registerSlash();
    toast("MessageSpammer 2.3 · 0ms=burst");
  }catch(e){log("onLoad",String(e));}
}
function onUnload(){
  try{spamStop("unload");}catch(_e){}
  for(var i=0;i<unpatches.length;i++){try{unpatches[i]();}catch(_e2){}}
  unpatches.length=0;
  slashRegistered=false;
  try{
    if(vendetta.commands&&typeof vendetta.commands.unregisterCommand==="function")
      vendetta.commands.unregisterCommand("spam");
  }catch(_e3){}
}

function Settings(){
  try{
    resolveMods();ensure();
    try{if(vendetta.storage&&vendetta.storage.useProxy)vendetta.storage.useProxy(storage);}catch(_e){}
    var React=M.React,RN=M.RN,Forms=M.Forms;
    if(!React||!React.createElement)return null;
    var status=(running?"RUNNING":"idle")+" · "+sent+"/"+(targetN||storage.count||"?")+(lastError?" · "+lastError:"");
    function setCount(v){var n=parseInt(String(v||"").replace(/[^\d]/g,""),10);if(n>0)try{storage.count=n;}catch(_e){}}
    function setDelay(v){var n=parseInt(String(v||"0").replace(/[^\d]/g,""),10);if(!(n>=0)||n!==n)n=0;try{storage.delayMs=n;}catch(_e){}}
    function setConc(v){var n=parseInt(String(v||"").replace(/[^\d]/g,""),10);if(n>=1&&n<=32)try{storage.concurrency=n;}catch(_e){}}
    if(Forms&&Forms.FormRow){
      var kids=[];
      kids.push(React.createElement(Forms.FormRow,{label:"Message Spammer 2.3",subLabel:status}));
      if(Forms.FormInput){
        kids.push(React.createElement(Forms.FormInput,{title:"Channel ID",value:String(storage.channelId||""),placeholder:"blank = current",onChange:function(v){try{storage.channelId=String(v||"");}catch(_e){}}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Message",value:String(storage.message||""),placeholder:"text",onChange:function(v){try{storage.message=String(v||"");}catch(_e){}}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Count",value:String(storage.count||5),onChange:function(v){setCount(v);}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Delay ms (0 = max speed burst)",value:String(storage.delayMs||0),onChange:function(v){setDelay(v);}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Concurrency (0ms mode, 1–32)",value:String(storage.concurrency||DEFAULT_CONCURRENCY),onChange:function(v){setConc(v);}}));
      }
      kids.push(React.createElement(Forms.FormRow,{label:running?"STOP":"START",subLabel:running?"spamstop":"0ms fires "+(storage.concurrency||DEFAULT_CONCURRENCY)+" at once",onPress:function(){if(running)spamStop("user");else spamStart();}}));
      kids.push(React.createElement(Forms.FormRow,{label:"/spam",subLabel:"slash · no dupe register"}));
      var body=Forms.FormSection?React.createElement(Forms.FormSection,{title:"Message Spammer"},kids):React.createElement(React.Fragment,null,kids);
      if(RN&&RN.ScrollView)return React.createElement(RN.ScrollView,{style:{flex:1},contentContainerStyle:{paddingBottom:64,flexGrow:1},keyboardShouldPersistTaps:"handled"},body);
      return body;
    }
  }catch(e){log("Settings",String(e));}
  return null;
}
return{onLoad:onLoad,onUnload:onUnload,settings:Settings};
})()
