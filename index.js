(()=>{
/**
 * MessageSpammer 2.2.0 by sy — Endcord only.
 * Shape: fade cogs/general.py spam / spamstop
 * Fix: never call MessageActions without nonce (was http 500 nonce of undefined)
 * Primary path: fetch/XHR like general.py. RestAPI second. MessageActions only with full payload+nonce.
 * Fields: channel id, message, count (no soft cap), delay/gap ms, start, spamstop, use current channel.
 */
var storage=vendetta.plugin.storage,logger=vendetta.logger,metro=vendetta.metro,ui=vendetta.ui||{};
function log(){try{var a=["[MessageSpammer]"];for(var i=0;i<arguments.length;i++)a.push(arguments[i]);if(logger&&logger.log)logger.log.apply(logger,a);}catch(_e){}}
function toast(m){try{if(ui.toasts&&ui.toasts.showToast)ui.toasts.showToast(String(m));}catch(_e){}log("toast:",m);}
function fbp(){try{if(metro.findByProps)return metro.findByProps.apply(metro,arguments);}catch(_e){}return null;}
function fbs(n){try{if(metro.findByStoreName)return metro.findByStoreName(n);}catch(_e){}return null;}

var abortFlags={};
var running=false,unpatches=[];
var runId=0;
var activeChannel="";
var sent=0;
var targetN=0;
var lastError="";
var lastStatus="";
var M={React:null,RN:null,Forms:null,Auth:null,MessageActions:null,Rest:null,SelectedChannel:null};

function ensure(){
  try{
    if(typeof storage.channelId!=="string")storage.channelId="";
    if(typeof storage.message!=="string")storage.message="";
    if(typeof storage.count!=="number"||!(storage.count>0)||storage.count!==Math.floor(storage.count))storage.count=5;
    if(typeof storage.delayMs!=="number"||!(storage.delayMs>=0)||isNaN(storage.delayMs))storage.delayMs=0;
  }catch(_e){}
}

function resolveMods(){
  try{M.React=(metro.common&&metro.common.React)||fbp("useState","useEffect","createElement");}catch(_e){}
  try{M.RN=(ui.components&&ui.components.General)||(metro.common&&metro.common.ReactNative)||fbp("View","Text","ScrollView","TextInput");}catch(_e2){}
  try{M.Forms=(ui.components&&ui.components.Forms)||fbp("FormSection","FormRow","FormInput")||fbp("FormRow","FormSwitch");}catch(_e3){}
  try{M.Auth=fbs("AuthenticationStore")||fbp("getToken")||fbp("getToken","getId");}catch(_e4){}
  try{M.MessageActions=fbp("sendMessage","editMessage")||fbp("sendMessage","receiveMessage")||fbp("sendMessage");}catch(_e5){}
  try{M.Rest=fbp("getAPIBaseURL","get")||fbp("post","get","put","patch","del")||fbp("post","get");}catch(_e6){}
  try{M.SelectedChannel=fbs("SelectedChannelStore")||fbp("getChannelId","getLastSelectedChannelId")||fbp("getChannelId");}catch(_e7){}
}

function getToken(){
  try{if(M.Auth&&typeof M.Auth.getToken==="function"){var t=M.Auth.getToken();if(t&&String(t).length>20)return String(t);}}catch(_e){}
  try{var m=fbp("getToken");if(m&&typeof m.getToken==="function"){var t2=m.getToken();if(t2&&String(t2).length>20)return String(t2);}}catch(_e2){}
  return "";
}

function currentChannelId(){
  try{
    if(M.SelectedChannel){
      if(typeof M.SelectedChannel.getChannelId==="function"){var c=M.SelectedChannel.getChannelId();if(c)return String(c);}
      if(typeof M.SelectedChannel.getLastSelectedChannelId==="function"){var c2=M.SelectedChannel.getLastSelectedChannelId();if(c2)return String(c2);}
    }
  }catch(_e){}
  return "";
}

function sleep(ms){return new Promise(function(r){setTimeout(r,Math.max(0,ms|0));});}

function makeNonce(){
  /* discord-style snowflake-ish nonce */
  var t=Date.now()-1420070400000;
  var r=Math.floor(Math.random()*4096);
  return String((t*Math.pow(2,22))+r);
}

/** general.py primary: POST /api/v9/channels/{id}/messages */
function sendFetch(channelId, content, token){
  var url="https://discord.com/api/v9/channels/"+String(channelId).trim()+"/messages";
  var headers={
    "Authorization":token||"",
    "Content-Type":"application/json",
    "User-Agent":"Mozilla/5.0"
  };
  var raw=JSON.stringify({content:String(content)});
  if(typeof fetch==="function"){
    return fetch(url,{method:"POST",headers:headers,body:raw}).then(function(r){
      return r.text().then(function(txt){
        var data=null;
        try{data=txt?JSON.parse(txt):null;}catch(_e){}
        return {status:r.status,data:data,via:"fetch"};
      });
    }).catch(function(e){return {status:0,data:null,via:"fetch",error:String(e)};});
  }
  return new Promise(function(resolve){
    try{
      var x=new XMLHttpRequest();
      x.open("POST",url,true);
      x.setRequestHeader("Authorization",token||"");
      x.setRequestHeader("Content-Type","application/json");
      x.onload=function(){
        var data=null;
        try{data=x.responseText?JSON.parse(x.responseText):null;}catch(_e){}
        resolve({status:x.status,data:data,via:"xhr"});
      };
      x.onerror=function(){resolve({status:0,data:null,via:"xhr",error:"network"});};
      x.send(raw);
    }catch(e){resolve({status:0,data:null,via:"xhr",error:String(e)});}
  });
}

function sendRest(channelId, content){
  if(!M.Rest||typeof M.Rest.post!=="function")return Promise.resolve(null);
  var path="/channels/"+String(channelId)+"/messages";
  var body={content:String(content)};
  var p=null;
  try{p=M.Rest.post({url:path,body:body});}catch(_eA){
    try{p=M.Rest.post(path,body);}catch(_eB){
      try{p=M.Rest.post({url:path,body:JSON.stringify(body)});}catch(_eC){return Promise.resolve(null);}
    }
  }
  if(!p||typeof p.then!=="function")return Promise.resolve(null);
  return p.then(function(){return {status:200,data:null,via:"rest"};}).catch(function(err){
    var st=(err&&(err.status||err.statusCode))||500;
    var data=err&&(err.body||err.data)||null;
    return {status:st,data:data,via:"rest",error:String(err&&err.message||err)};
  });
}

function sendActions(channelId, content){
  if(!M.MessageActions||typeof M.MessageActions.sendMessage!=="function")return Promise.resolve(null);
  var nonce=makeNonce();
  var msg={
    content:String(content),
    tts:false,
    invalidEmojis:[],
    validNonShortcutEmojis:[],
    nonce:nonce
  };
  try{
    /* common mobile signatures */
    var ret=null;
    try{ret=M.MessageActions.sendMessage(String(channelId),msg,void 0,{nonce:nonce});}
    catch(_e1){
      try{ret=M.MessageActions.sendMessage(String(channelId),msg);}
      catch(_e2){return Promise.resolve({status:500,data:null,via:"actions",error:String(_e2)}); }
    }
    return Promise.resolve(ret).then(function(){
      return {status:200,data:null,via:"actions"};
    }).catch(function(err){
      var st=(err&&(err.status||err.statusCode))||0;
      var msgE=String(err&&(err.message||err)||err);
      if(!st&&/429/.test(msgE))st=429;
      if(!st&&/403|Forbidden/i.test(msgE))st=403;
      if(!st&&/401|Unauthorized/i.test(msgE))st=401;
      if(!st&&/nonce/i.test(msgE))st=0; /* treat as unavailable, fall through */
      if(!st)st=500;
      return {status:st,data:err&&(err.body||err.data)||null,via:"actions",error:msgE};
    });
  }catch(e){
    return Promise.resolve({status:0,data:null,via:"actions",error:String(e)});
  }
}

function sendOnce(channelId, content, token){
  /* general.py order: raw HTTP first when token exists — avoids nonce crash */
  if(token){
    return sendFetch(channelId,content,token).then(function(r){
      if(r&&r.status&&r.status!==0)return r;
      return sendRest(channelId,content).then(function(r2){return r2||r;});
    });
  }
  /* no token exposed — try Rest then Actions with nonce */
  return sendRest(channelId,content).then(function(r){
    if(r&&(r.status===200||r.status===201||r.status===429||r.status===401||r.status===403||r.status===404))return r;
    return sendActions(channelId,content).then(function(r2){
      if(r2&&r2.status&&!/nonce/i.test(r2.error||""))return r2;
      return r||r2||{status:0,error:"no send path"};
    });
  });
}

function spamStop(reason){
  var cid=activeChannel||String(storage.channelId||"").trim();
  if(cid)abortFlags[cid]=true;
  running=false;
  lastStatus="stopped";
  log("spamstop",reason||"","sent="+sent+"/"+targetN);
  toast("spam abort · "+sent+"/"+(targetN||"?")+(reason?" · "+reason:""));
}

function spamStart(){
  ensure();
  resolveMods();
  if(running){toast("Already running — spamstop first");return;}

  var channelId=String(storage.channelId||"").trim();
  if(!channelId){
    channelId=currentChannelId();
    if(channelId){try{storage.channelId=channelId;}catch(_e){}}
  }
  var text=String(storage.message||"");
  var n=Number(storage.count);
  var gapMs=Number(storage.delayMs)||0;

  if(!channelId||!/^\d{5,32}$/.test(channelId)){toast("set channel id (or open a channel)");return;}
  if(!text){toast("usage: spam <count> <text>");return;}
  if(text.length>2000){toast("text max 2000 chars");return;}
  if(!(n>0)||n!==Math.floor(n)||isNaN(n)){toast("usage: spam <count> <text>");return;}
  if(n>1e9){toast("count too large");return;}

  var token=getToken();
  if(!token&&!(M.Rest&&M.Rest.post)&&!(M.MessageActions&&M.MessageActions.sendMessage)){
    toast("no token / no send module");
    return;
  }

  abortFlags[channelId]=false;
  activeChannel=channelId;
  running=true;
  sent=0;
  targetN=n;
  lastError="";
  lastStatus="running";
  var myRun=++runId;
  toast("spam "+n+"× → "+channelId+(gapMs?" · gap "+gapMs+"ms":" · 0-delay"));
  log("spam start n="+n+" gap="+gapMs+" ch="+channelId+" token="+(token?"yes":"no"));

  (async function run(){
    var stop=false;
    for(var i=0;i<n;i++){
      if(myRun!==runId)return;
      if(stop||abortFlags[channelId]||!running)break;

      var ok=false;
      for(var attempt=0;attempt<8;attempt++){
        if(myRun!==runId)return;
        if(stop||abortFlags[channelId]||!running)break;
        try{
          var res=await sendOnce(channelId,text,token);
          var st=res&&res.status;
          if(st===200||st===201){
            sent++;
            ok=true;
            lastStatus="ok via "+(res.via||"?");
            if(sent%25===0||sent===n)toast("spam "+sent+"/"+n);
            if(gapMs>0)await sleep(gapMs);
            break;
          }
          if(st===429){
            var ra=1.25,isGlobal=false;
            try{
              if(res.data){
                if(typeof res.data.retry_after==="number")ra=res.data.retry_after;
                else ra=parseFloat(res.data.retry_after)||1.25;
                isGlobal=!!res.data.global;
              }
            }catch(_e){}
            log("429 ra="+ra+" global="+isGlobal+" via="+(res.via||"")+" att="+attempt);
            lastError="429 "+ra+"s";
            if(isGlobal||ra>=10.0){stop=true;lastError="rate limit";break;}
            await sleep(Math.min(Math.max(ra,0.05)+0.05,45)*1000);
            continue;
          }
          if(st===401||st===403){stop=true;lastError="no access "+st;break;}
          if(st===404){stop=true;lastError="channel 404";break;}
          lastError="http "+st+(res&&res.error?" "+String(res.error).slice(0,80):"");
          await sleep(50);
          break;
        }catch(e){
          lastError=String(e&&e.message?e.message:e);
          log("err",lastError);
          await sleep(100);
        }
      }
      if(!ok&&stop)break;
    }

    try{delete abortFlags[channelId];}catch(_e){}
    if(myRun===runId){
      running=false;
      activeChannel="";
      lastStatus="done";
      var msg="spam "+sent+"/"+n;
      if(lastError)msg+=" · "+lastError;
      toast(msg);
      log("spam done",msg);
    }
  })();
}

function fillChannel(){
  resolveMods();
  var c=currentChannelId();
  if(c){try{storage.channelId=c;}catch(_e){}toast("channel → "+c);return c;}
  toast("no selected channel");
  return "";
}


function registerSlash(){
  try{
    var Commands=fbp("registerCommand")||fbp("registerCommand","unregisterCommand")||(vendetta.commands&&vendetta.commands);
    var reg=null;
    if(Commands&&typeof Commands.registerCommand==="function")reg=Commands.registerCommand.bind(Commands);
    else if(vendetta.commands&&typeof vendetta.commands.registerCommand==="function")reg=vendetta.commands.registerCommand.bind(vendetta.commands);
    if(!reg){log("no CommandsAPI");return false;}
    var un=reg({
      name:"spam",
      description:"Spam a message (Message Spammer)",
      options:[
        {name:"message",displayName:"message",description:"Text to spam",required:false,type:3},
        {name:"count",displayName:"count",description:"How many messages",required:false,type:4},
        {name:"delay",displayName:"delay",description:"Delay ms between messages",required:false,type:4},
        {name:"channel",displayName:"channel",description:"Channel ID (default current)",required:false,type:3}
      ],
      execute:function(args,ctx){
        try{
          var get=function(n){if(!args)return null;for(var i=0;i<args.length;i++)if(args[i]&&args[i].name===n)return args[i].value;return null;};
          var msg=get("message");if(msg!=null)storage.message=String(msg);
          var c=get("count");if(c!=null)storage.count=Number(c)||storage.count;
          var d=get("delay");if(d!=null)storage.gapMs=Number(d)||0;
          var ch=get("channel");
          if(ch)storage.channelId=String(ch);
          else if(ctx&&ctx.channel&&ctx.channel.id)storage.channelId=String(ctx.channel.id);
          else if(ctx&&ctx.channelId)storage.channelId=String(ctx.channelId);
          spamStart();
          return{type:4,data:{content:"spam started → "+(storage.channelId||"?")}};
        }catch(e){return{type:4,data:{content:"spam error: "+String(e)}};}
      }
    });
    if(typeof un==="function")unpatches.push(un);
    log("slash /spam registered");
    return true;
  }catch(e){log("registerSlash",String(e));return false;}
}

function onLoad(){
  try{registerSlash();}catch(_e){}
  try{
    ensure();resolveMods();
    log("onLoad MessageSpammer 2.2.0");
    toast("MessageSpammer 2.2.0");
  }catch(e){log("onLoad",String(e));}
}
function onUnload(){
  for(var i=0;i<unpatches.length;i++){try{unpatches[i]();}catch(_e){}}unpatches.length=0;
  try{runId++;var cid=activeChannel||String(storage.channelId||"").trim();if(cid)abortFlags[cid]=true;}catch(_e){}
  running=false;
  log("onUnload sent="+sent);
}

function Settings(){
  resolveMods();
  try{if(vendetta.storage&&vendetta.storage.useProxy)vendetta.storage.useProxy(storage);}catch(_e){}
  ensure();
  var React=M.React,RN=M.RN,Forms=M.Forms;
  if(!React||!React.createElement)return null;

  function setStr(key,val){try{storage[key]=String(val==null?"":val);}catch(_e){}}
  function setCount(v){var n=parseInt(String(v||"").replace(/[^\d]/g,""),10);if(n>0&&n===n)try{storage.count=n;}catch(_e){}}
  function setDelay(v){var n=parseInt(String(v||"0").replace(/[^\d]/g,""),10);if(!(n>=0)||n!==n)n=0;try{storage.delayMs=n;}catch(_e){}}

  var status=(running?"RUNNING":"idle")+" · spam "+sent+"/"+(targetN||storage.count||"?")+(lastError?" · "+lastError:"");

  if(Forms&&Forms.FormRow){
    try{
      var kids=[];
      kids.push(React.createElement(Forms.FormRow,{label:"MessageSpammer 2.2.0",subLabel:status}));
      if(Forms.FormDivider)kids.push(React.createElement(Forms.FormDivider,null));
      if(Forms.FormInput){
        kids.push(React.createElement(Forms.FormInput,{title:"Channel ID",value:String(storage.channelId||""),placeholder:"snowflake",onChange:function(v){setStr("channelId",String(v||"").replace(/[^\d]/g,""));}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Text",value:String(storage.message||""),placeholder:"spam message (max 2000)",onChange:function(v){setStr("message",v);}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Count (any amount)",value:String(storage.count||5),placeholder:"5",onChange:function(v){setCount(v);}}));
        kids.push(React.createElement(Forms.FormInput,{title:"Delay / gap ms (0 = max speed)",value:String(storage.delayMs||0),placeholder:"0",onChange:function(v){setDelay(v);}}));
      }else{
        kids.push(React.createElement(Forms.FormRow,{label:"Channel ID",subLabel:storage.channelId||"(empty)"}));
        kids.push(React.createElement(Forms.FormRow,{label:"Text",subLabel:(storage.message||"(empty)").slice(0,100)}));
        kids.push(React.createElement(Forms.FormRow,{label:"Count / Delay ms",subLabel:String(storage.count)+" / "+String(storage.delayMs)}));
      }
      if(Forms.FormDivider)kids.push(React.createElement(Forms.FormDivider,null));
      kids.push(React.createElement(Forms.FormRow,{label:"Use current channel",subLabel:currentChannelId()||"none selected",onPress:fillChannel}));
      kids.push(React.createElement(Forms.FormRow,{label:"Start spam",subLabel:"general.py · fetch first · 8 retries",onPress:spamStart}));
      kids.push(React.createElement(Forms.FormRow,{label:"spamstop",subLabel:"abort active run",onPress:function(){spamStop("user");}}));
      kids.push(React.createElement(Forms.FormRow,{label:"Status",subLabel:status+(lastStatus?" · "+lastStatus:"")}));
      if(Forms.FormSection)return React.createElement(Forms.FormSection,{title:"Spam (general.py)"},kids);
      return React.createElement(React.Fragment||"div",null,kids);
    }catch(e){log("Forms",String(e));}
  }

  if(RN&&(RN.ScrollView||RN.View)&&RN.Text){
    try{
      var Scroll=RN.ScrollView||RN.View;
      var Touch=RN.TouchableOpacity||RN.Pressable||RN.View;
      var TI=RN.TextInput;
      var rows=[];
      rows.push(React.createElement(RN.Text,{key:"h",style:{color:"#fff",fontSize:18,fontWeight:"700",margin:16}},"MessageSpammer 2.2.0"));
      rows.push(React.createElement(RN.Text,{key:"s",style:{color:"#888",marginHorizontal:16,marginBottom:8}},"general.py · delay field · fetch-first (no nonce crash)"));
      rows.push(React.createElement(RN.Text,{key:"st",style:{color:running?"#3BA55D":"#888",marginHorizontal:16,marginBottom:12}},status));
      function field(key,label,ph,kb,onSet){
        rows.push(React.createElement(RN.Text,{key:key+"l",style:{color:"#bbb",marginHorizontal:16,marginTop:8}},label));
        if(TI)rows.push(React.createElement(TI,{key:key+"i",value:String(storage[key]==null?"":storage[key]),placeholder:ph,placeholderTextColor:"#666",keyboardType:kb||"default",multiline:key==="message",onChangeText:onSet,style:{color:"#fff",backgroundColor:"#1e1f22",marginHorizontal:16,borderRadius:8,padding:12,marginTop:4}}));
      }
      field("channelId","Channel ID","snowflake","number-pad",function(t){setStr("channelId",String(t||"").replace(/[^\d]/g,""));});
      field("message","Text","message body","default",function(t){setStr("message",t);});
      field("count","Count","5","number-pad",function(t){setCount(t);});
      field("delayMs","Delay / gap ms (0 = max speed)","0","number-pad",function(t){setDelay(t);});
      function btn(key,label,color,fn){rows.push(React.createElement(Touch,{key:key,onPress:fn,style:{padding:14,backgroundColor:color,marginHorizontal:16,borderRadius:8,marginTop:10}},React.createElement(RN.Text,{style:{color:"#fff",textAlign:"center",fontWeight:"700"}},label)));}
      btn("fill","Use current channel","#4e5058",fillChannel);
      btn("start","Start spam","#5865F2",spamStart);
      btn("stop","spamstop","#ED4245",function(){spamStop("user");});
      return React.createElement(Scroll,{style:{flex:1},contentContainerStyle:{paddingBottom:48},keyboardShouldPersistTaps:"handled"},rows);
    }catch(e){log("RN",String(e));}
  }
  return null;
}

return{onLoad:onLoad,onUnload:onUnload,settings:Settings};
})()
