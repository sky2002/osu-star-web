import {analyze} from './md-fine.mjs';
import fineModel from './md-fine-model.js';
import displayModel from './md-display-model.js';
import {AXES,displayAxes} from './md-display.mjs';
import {memberships} from './md-weights.js';
import {refined} from './md-refined.js';

// A diagnostic observer is installed only by the offline parity runner.
// It receives borrowed views; the ordinary request serializes no matrix.
let observer=null;
export function observeMatrix(fn){observer=fn;}

export function readMultidim({notes,actions,rate,grid,scores,lazy,losses,star,theta,config,head}) {
  const events=notes.map(([s,e,c])=>[s,c,e]);
  const physicalEvents=Array.from(actions.heads,i=>{
    const k=actions.noteOf[i];
    return [actions.times[i]*rate,notes[k][2],actions.times[i]*rate];
  });
  const index=new Int32Array(notes.length);
  actions.heads.forEach((h,i)=>{index[actions.noteOf[h]]=i;});
  actions.lnT.forEach(t=>{physicalEvents[index[actions.noteOf[t]]][2]=actions.times[t]*rate;});
  const weights=memberships(physicalEvents);
  const regular=grid.slice(0,-1),n=notes.length;
  const matrix=lazy?.matrix??scores?.subarray(0,regular.length*n);
  if(!matrix||matrix.length!==regular.length*n) throw Error('缺少逐音能力网格');
  const trace=lazy?.samples.read()??{levels:[],which:new Int32Array(0),notes:new Int32Array(0),scores:new Float32Array(0)};
  const row={n,...refined(regular,matrix,weights,losses,trace,config.u0,config.top,theta,head,config.sc)};
  const stars=displayAxes(displayModel,row);
  const axes=AXES.map((axis,i)=>({axis,n:row.mass[i],theta:row.theta[i],star:stars[i],
    status:row.status[i],residual:row.residual[i],loss_share:row.lossShare[i]}));
  const profile=analyze(events,rate,fineModel);
  if(observer) observer({events,physicalEvents,grid:regular,matrix,losses,n,b0:config.u0,top:config.top,theta,star,trace,head,scale:config.sc});
  return {axes,profile,row,lossSource:row.lossShare.some(x=>x!==null)?'reconstructed_at_axis_protocol_total_root':'outside_observed_grid'};
}
