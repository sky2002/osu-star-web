const cachePrefix='tizhi-v4-total-2026-11-23-v1:';
export async function cachedRating(storage,key,calculate) {
  const name=cachePrefix+key;
  let cacheWarning=null;
  if (storage) {
    try {
      const raw=storage.getItem(name);
      if (raw!==null) {
        const value=JSON.parse(raw);
        if (value.ok===true && Number.isFinite(value.star) && Number.isFinite(value.theta)) return value;
      }
    } catch {cacheWarning='浏览器星数缓存不可读，本次重新计算。';}
  }
  const result=await calculate();
  if (storage && result.ok) {
    try {storage.setItem(name,JSON.stringify(result));}
    catch {cacheWarning='浏览器未能保存星数缓存，再次导入时会重新计算。';}
  }
  return cacheWarning ? {...result,cacheWarning} : result;
}
