// Sequential iteration preserves side-effect ordering and predicate short-circuiting.
export async function asyncMap(values,fn){const result=[];for(let i=0;i<values.length;i++)result.push(await fn(values[i],i,values));return result;}
export async function asyncForEach(values,fn){for(let i=0;i<values.length;i++)await fn(values[i],i,values);}
export async function asyncFilter(values,fn){const result=[];for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))result.push(values[i]);return result;}
export async function asyncSome(values,fn){for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))return true;return false;}
export async function asyncEvery(values,fn){for(let i=0;i<values.length;i++)if(!await fn(values[i],i,values))return false;return true;}
export async function asyncFind(values,fn){for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))return values[i];}
export async function asyncFindIndex(values,fn){for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))return i;return -1;}
export async function asyncReduce(values,fn,...initial){let i=0,result;if(initial.length)result=initial[0];else {if(!values.length)throw new TypeError('Reduce of empty array');result=values[i++];}for(;i<values.length;i++)result=await fn(result,values[i],i,values);return result;}

export async function asyncFlatMap(values,fn){return (await asyncMap(values,fn)).flat();}
