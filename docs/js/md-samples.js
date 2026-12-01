// Keep only scalar scores actually computed by the existing roots. Sparse
// samples are indexed by (ability, object), independently of axis membership.
export function sampleTrace(grid,n) {
  const levels=[],ids=new Map(),left=grid[0],step=grid[1]-left;
  let notes=new Int32Array(4096),which=new Int32Array(4096),scores=new Float32Array(4096),count=0;
  // Keep bounded pages for previously visited non-grid levels.
  const pageSize=128, pageLimit=16384, stride=Math.ceil(n/pageSize);
  const pages=new Map(), fifo=[];
  let next=0, previousKey=-1, previousPage;
  function at(scorer,i,t,id) {
    if(id<0)return scorer.at(i,t);
    const pageNumber=Math.floor(i/pageSize), key=id*stride+pageNumber;
    if(key!==previousKey) {
      let page=pages.get(key);
      if(!page) {
        if(fifo.length<pageLimit) {
          page=new Float32Array(pageSize);
          fifo.push(key);
        } else {
          const old=fifo[next];
          page=pages.get(old);
          pages.delete(old);
          fifo[next]=key;
          next=(next+1)%pageLimit;
        }
        page.fill(NaN);
        pages.set(key,page);
      }
      previousKey=key;
      previousPage=page;
    }
    const offset=i-pageNumber*pageSize;
    let value=previousPage[offset];
    if(Number.isNaN(value)) {
      previousPage[offset]=scorer.at(i,t);
      value=previousPage[offset];
    }
    push(i,id,value);
    return value;
  }

  function level(t) {
    const x=(t-left)/step;
    if(Number.isInteger(x)&&x>=0&&x<grid.length-1)return -1;
    let id=ids.get(t);
    if(id===undefined){id=levels.length;levels.push(t);ids.set(t,id);}
    return id;
  }
  function push(i,j,value) {
    if(j<0)return;
    if(count===notes.length) {
      function grow(a){const b=new a.constructor(2*a.length);b.set(a);return b;}
      notes=grow(notes);which=grow(which);scores=grow(scores);
    }
    notes[count]=i;which[count]=j;scores[count++]=value;
  }
  function read(){return {levels,notes:notes.subarray(0,count),which:which.subarray(0,count),scores:scores.subarray(0,count)};}
  return {level,push,at,read};
}
