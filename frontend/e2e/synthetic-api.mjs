// All Worker requests are answered locally; unknown or external requests fail closed.
import { tokyoToday } from '../wish-expiry.mjs';
const user={id:'00000000-0000-4000-8000-000000000001',displayName:'テスト利用者'};
const group={groupId:'synthetic-group-a',memberId:'member-a',memberName:'テスト利用者',groupName:'合成グループ',inviteCode:'MP-SYNTHETIC'};
const members=[{memberId:'member-a',userId:user.id,memberName:user.displayName},
  {memberId:'member-b',userId:'00000000-0000-4000-8000-000000000002',memberName:'田中'}];
const privateMarkers=['私的タイトルSECRET','私的メモSECRET','勤務先SECRET','給与SECRET','家計簿SECRET'];
const date=tokyoToday();

export function syntheticApi({legacyEnabled=false,acknowledged=false,includeExpired=false,extraBusyMember=false,anonymousBusy=false,personalSyncActive=false,syncFailures=0,personalCreateFailures=0,groupErrorPath='',frontendOrigin='http://127.0.0.1:5517',apiOrigin='http://127.0.0.1:8787',groups=[group],availabilityMode='success',holdAvailability=false,wishReactable=false}={}) {
  let releaseAvailability;
  const availabilityGate=holdAvailability?new Promise(resolve=>{releaseAvailability=resolve;}):Promise.resolve();
  const state={legacyEnabled,acknowledged,personalSyncActive,syncFailuresRemaining:syncFailures,personalCreateFailuresRemaining:personalCreateFailures,groupErrorPath,requests:[],outside:[],groups,availabilityPending:0,releaseAvailability:()=>releaseAvailability?.()};
  const event=()=>({id:'anonymous-busy',sourceType:'busy',eventDate:date,start:'13:00',end:'15:00',
    title:'予定あり',busyDisplayName:'田中'});
  async function attach(context) {
    await context.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin===frontendOrigin && !url.pathname.startsWith('/api/')) return route.continue();
      if(url.origin!==apiOrigin||!url.pathname.startsWith('/api/')) {
        state.outside.push(url.origin+url.pathname);return route.abort();
      }
      const path=url.pathname;
      if(request.method()==='OPTIONS') return route.fulfill({status:204,headers:{
        'Access-Control-Allow-Origin':frontendOrigin,
        'Access-Control-Allow-Credentials':'true',
        'Access-Control-Allow-Headers':'content-type',
        'Access-Control-Allow-Methods':'GET,POST,OPTIONS',
      }});
      let body={};try{body=request.postDataJSON()||{};}catch{}
      state.requests.push({path,method:request.method(),body});
      let status=200,data={};
      if(path==='/api/auth/me') data={user};
      else if(path==='/api/expenses/sync') data={ownerId:user.id,active:false,records:[],cursor:0,hasMore:false};
      else if(path===groupErrorPath) {status=422;data={error:'合成テストのグループエラーです。'};}
      else if(path==='/api/groups/create') data={membership:{groupId:'synthetic-created-group',memberId:'created-member',memberName:body.memberName,
        groupName:body.name,inviteCode:'MP-CREATED',memberCount:1}};
      else if(path==='/api/groups/join') data={membership:{groupId:'synthetic-joined-group',memberId:'joined-member',memberName:body.memberName,
        groupName:'招待参加グループ',inviteCode:body.inviteCode,memberCount:2}};
      else if(path==='/api/personal/events/status') data={active:state.personalSyncActive};
      else if(path==='/api/personal/events/activate') {state.personalSyncActive=true;data={ok:true,active:true};}
      else if(path==='/api/personal/events/sync'&&state.syncFailuresRemaining>0) {
        state.syncFailuresRemaining-=1;status=503;data={error:'合成テストの一時的な同期エラーです。'};
      }
      else if(path==='/api/personal/events/sync') data={events:[],cursor:Number(url.searchParams.get('cursor')||0),hasMore:false};
      else if(path==='/api/personal/events') data={events:[]};
      else if(path==='/api/personal/events/create'&&state.personalCreateFailuresRemaining>0) {
        state.personalCreateFailuresRemaining-=1;status=503;data={error:'Synthetic personal event save failure'};
      }
      else if(path==='/api/personal/events/create') data={event:{...body.event,id:body.id,version:1,deleted:false}};
      else if(path==='/api/personal/events/import') {
        const input=body.event||{};
        data={event:{...input,id:`restored-${body.sourceId}`,version:1,deleted:false},migrationConflict:false};
      }
      else if(path==='/api/groups/mine') data={groups};
      else if(path==='/api/profile') data={profile:{displayName:user.displayName,profileIcon:'🌿',email:'synthetic@example.invalid'}};
      else if(path==='/api/push/config') data={publicKey:'synthetic-public-key'};
      else if(path==='/api/notifications/count') data={count:0};
      else if(path==='/api/shared/named-busy/notice') {
        data={acknowledged:true,policy:'group',requiresAcknowledgement:false};
      }
      else if(path==='/api/shared/named-busy/setting') data={enabled:true,policy:'group',configurable:false};
      else if(path==='/api/shared/named-busy/update') {
        status=409;data={error:'名前表示の切替設定は終了しました。画面を更新してください',code:'NAMED_BUSY_POLICY_CHANGED'};
      }
      else if(path==='/api/shared/named-busy/timeline') data={members:members.map(m=>({name:m.memberName,
        sharing:true,status:'confirmed',
        busy:m.userId==='00000000-0000-4000-8000-000000000002'&&body.date===date?[{start:'13:00',end:'15:00'}]:[],tentative:[]}))};
      else if(path==='/api/groups/members/list') data={members};
      else if(path==='/api/groups/wishes/list') data={wishes:Array.from({length:4},(_,i)=>({id:`synthetic-wish-${i}`,wishDate:includeExpired&&i===0?'2020-01-01':date,
        message:`合成の遊びたい日 ${i+1}`,ownerName:'テスト利用者',userId:wishReactable&&i===0?'00000000-0000-4000-8000-000000000003':user.id,isOwn:!wishReactable||i!==0,
        managementState:'open',isAllDay:false,start:'18:00',end:'20:00',interestedUsers:[]}))};
      else if(['/api/groups/wishes/create','/api/groups/wishes/update','/api/groups/wishes/delete','/api/groups/wishes/react','/api/groups/wishes/unreact'].includes(path)) data={};
      else if(path==='/api/shared/events/list') data={events:[event(),...(extraBusyMember?[{
        id:'second-busy',sourceType:'busy',eventDate:date,start:'13:00',end:'15:00',title:'予定あり',
        busyDisplayName:'佐藤',
      }]:[]),...(anonymousBusy?[{id:'other-group-busy',sourceType:'busy',eventDate:date,start:'18:00',end:'20:00',title:'予定あり'}]:[])]};
      else if(path==='/api/shared/availability/search') {
        if(holdAvailability){state.availabilityPending+=1;await availabilityGate;state.availabilityPending-=1;}
        if(availabilityMode==='error'){status=503;data={error:'Synthetic availability failure'};}
        else if(availabilityMode==='empty') data={days:[],recommendations:[]};
        else {
          const duration=Number(body.durationMinutes)||120,windowStart=Number(body.windowStart)||540,windowEnd=Number(body.windowEnd)||1320;
          const minimum=Number(body.minimumParticipants)||2,timelineSlots=[];
          for(let start=windowStart;start+duration<=windowEnd;start+=30){
            const time=`${String(Math.floor(start/60)).padStart(2,'0')}:${String(start%60).padStart(2,'0')}`;
            const hard=time==='09:00'?1:0,tentative=time==='09:30'?1:0,unknown=time==='10:00'?1:0;
            const clear=time==='16:00'?2:(hard||tentative||unknown||time==='10:30'?1:0);
            const meetsMinimum=availabilityMode!=='no-candidate'&&clear>=minimum;
            timelineSlots.push({date,start:time,end:`${String(Math.floor((start+duration)/60)).padStart(2,'0')}:${String((start+duration)%60).padStart(2,'0')}`,
              hardConflictCount:hard,tentativeConflictCount:tentative,unconfirmedCount:unknown,registeredClearCount:clear,
              meetsMinimum,allRegisteredClear:clear===2&&hard===0&&tentative===0&&unknown===0,needsConfirmation:unknown>0,
              reason:'Synthetic availability slot'});
          }
          const candidates=timelineSlots.filter(slot=>slot.meetsMinimum).sort((a,b)=>
            Number(b.allRegisteredClear)-Number(a.allRegisteredClear)||a.start.localeCompare(b.start));
          const chosen=candidates.find(slot=>slot.start==='16:00')||candidates[0];
          data={days:[{date,unconfirmedUserIds:[],slots:timelineSlots.filter(slot=>slot.meetsMinimum),timelineSlots}],
            recommendations:chosen?[{...chosen}]:[]};
        }
      }
      else if(path==='/api/wage') data={wage:Number(body.hourly||0)*Number(body.hours||0)};
      else if(path==='/api/budget') {
        const remaining=Number(body.income||0)-Number(body.fixed||0)-Number(body.saving||0)-Number(body.spent||0);
        data={remaining,daily:Math.round(remaining/30),status:'safe',message:'このペースなら目標貯金を達成できます'};
      }
      else {status=501;data={error:`Synthetic API has no fixture for ${path}`};}
      try { await route.fulfill({status,contentType:'application/json',headers:{'Access-Control-Allow-Origin':frontendOrigin,'Access-Control-Allow-Credentials':'true'},body:JSON.stringify(data)}); }
      catch (error) { if (!request.failure()) throw error; }
    });
  }
  return {state,attach,privateMarkers,group,date};
}
